import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, extname, isAbsolute, join } from 'node:path';
import { readNdjson } from '../../acp-runtime-utils/src/ndjson.mjs';
import { createAgyStdioAcp } from './acp-stdio.mjs';
import { materializeAgyNativeSkills } from './native-cli/agy-native-skills.ts';
import { preflightAgyNativeWorkspace } from './native-cli/agy-native-policy.ts';
import { acceptsAgyAcpResume, restoreAgyAcpSnapshot } from './native-acp-snapshot.mjs';

const nativeKey = /^[a-z0-9][a-z0-9_-]{0,199}$/i;
const fileTools = ['view_file', 'read_file', 'write_to_file', 'write_file', 'replace_file_content', 'edit_file'];
const targetKeys = ['Path', 'TargetFile', 'target_file', 'FilePath', 'file_path', 'AbsolutePath', 'absolute_path', 'path'];
const mimeTypes = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };

function directory(path) {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) mkdirSync(path, { mode: 0o700 });
  else if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error('Antigravity ACP profile is unsafe');
}

function sessionFile(input, nativeId) {
  if (typeof nativeId !== 'string' || !nativeKey.test(nativeId)) throw new Error('Antigravity ACP conversation is invalid');
  return join(input.profileHome, 'bindings', createHash('sha256').update(nativeId).digest('hex'));
}

function retainedSession(input, readOnly) {
  if (!input.nativeSessionId) return;
  const locator = sessionFile(input, input.nativeSessionId);
  const file = lstatSync(locator, { throwIfNoEntry: false });
  if (file && (!file.isFile() || file.isSymbolicLink())) throw new Error('Antigravity ACP binding is unsafe');
  const saved = file ? JSON.parse(readFileSync(locator, 'utf8')) : input.nativeSessionBinding;
  if (
    saved?.v !== 1 || saved.carrier !== 'agy_acp' || saved.cliSessionId !== input.nativeSessionId ||
    saved.profileHome !== input.profileHome || !acceptsAgyAcpResume(input, saved) ||
    !['cat-cafe-' + input.role, 'cat-cafe-host-' + input.role + '-readonly'].includes(saved.agentName) ||
    (!readOnly && saved.agentName.endsWith('-readonly'))
  ) throw new Error('Antigravity ACP conversation unavailable');
  return saved;
}

function config(input) {
  const fields = input.profileSettings;
  const registration = input.acpRegistration;
  if (
    registration?.authType !== 'oauth' || registration.transport === 'httpstream' ||
    registration.permissionPolicy === 'auto_allow' || registration.hasProtocolAdapter ||
    registration.hasEnvironmentOverrides || registration.hasArgumentOverrides ||
    registration.startupArgs?.length !== 1 || registration.startupArgs[0] !== 'acp' ||
    !/^agy(?:\.exe)?$/i.test(basename(registration.command)) ||
    (isAbsolute(registration.command) ? realpathSync(registration.command) !== input.command : basename(registration.command) !== registration.command)
  ) throw new Error('AGY_NATIVE_SETUP_REQUIRED');
  const trusted = fields['agyProfile.trustedWorkspaces']?.some((path) =>
    lstatSync(path, { throwIfNoEntry: false }) && realpathSync(path) === input.workspace);
  if (
    fields['agyProfile.enabled'] !== true || fields['agyProfile.carrier'] !== 'acp' ||
    fields['agyProfile.model'] !== input.model || (!trusted && fields['agyProfile.autoApprove'] !== true)
  ) throw new Error('AGY_NATIVE_SETUP_REQUIRED');
  const allowWorkspaceWrites = !input.readOnly && trusted && fields.executionApproval !== 'ask_user' &&
    input.executionPreferences?.workspaceWriteApproval !== 'ask_user' &&
    Boolean(fields['agyProfile.autoApprove'] || fields['agyProfile.allowWorkspaceWrites']);
  const askUser = !input.readOnly && trusted && !allowWorkspaceWrites && Boolean(input.approvalBridgeFile);
  const tools = allowWorkspaceWrites || askUser ? input.requiredTools?.length ? input.requiredTools : fileTools : [];
  if (input.requiredTools?.some((tool) => !tools.includes(tool) || !fileTools.includes(tool)))
    throw new Error('Antigravity ACP requested tools are unavailable');
  const readOnly = !tools.length;
  const agentName = readOnly ? 'cat-cafe-host-' + input.role + '-readonly' : 'cat-cafe-' + input.role;
  if (!preflightAgyNativeWorkspace(input.workspace, {
    hostAgentName: agentName, allowWorkspaceExecutableConfig: !readOnly && fields['agyProfile.allowWorkspaceExecutableConfig'] === true,
  }).ok) throw new Error('Antigravity ACP workspace executable configuration is not admitted');
  return { readOnly, tools, askUser, agentName, saved: retainedSession(input, readOnly) };
}

export function inspectAgyAcp(input) {
  config(input);
  return { event: 'binding', nativeSessionId: input.nativeSessionId };
}

function prepareProfile(input) {
  const gemini = join(input.profileHome, '.gemini');
  directory(gemini);
  directory(join(gemini, 'config'));
  const data = join(gemini, 'antigravity-acp');
  directory(data);
  const settings = join(data, 'settings.json');
  const existing = lstatSync(settings, { throwIfNoEntry: false });
  if (!existing) writeFileSync(settings, JSON.stringify({ auth: { type: 'oauth-personal' } }), { flag: 'wx', mode: 0o600 });
  else if (!existing.isFile() || existing.isSymbolicLink() || JSON.parse(readFileSync(settings, 'utf8')).auth?.type !== 'oauth-personal')
    throw new Error('Antigravity ACP settings require personal OAuth');
  materializeAgyNativeSkills({
    profileHome: input.profileHome, workspace: input.workspace, candidates: input.skillMounts, canonicalOnly: true,
  });
  return gemini;
}

export async function runAgyAcpHelper(input, writeRecord) {
  const preferences = config(input);
  const gemini = prepareProfile(input);
  await restoreAgyAcpSnapshot(input, preferences.saved);
  const env = { ...process.env };
  delete env.AGENT_ADAPTER_INPUT_FILE;
  const native = spawn(input.command, [...input.args, 'acp'], {
    cwd: process.cwd(), windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
    env: {
      ...env, GEMINI_HOME: gemini, AGY_ACP_DEFAULT_MODEL: input.model,
      CAT_CAFE_RUNTIME_ROOT: input.hostRuntimeRoot, CAT_CAFE_NATIVE_TOOL_HOME: input.hostHome,
      CAT_CAFE_NATIVE_NONINTERACTIVE_GIT: '1', AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    },
  });
  const closed = once(native, 'close');
  void closed.catch(() => undefined);
  const acp = createAgyStdioAcp({
    stdout: native.stdout, stderr: [],
    write: (bytes) => new Promise((resolve, reject) => native.stdin.write(bytes, (error) => error ? reject(error) : resolve())),
    async terminate() {
      if (native.exitCode === null && native.signalCode === null) native.kill();
      await closed;
    },
  });
  const signal = AbortSignal.timeout(10 * 60_000);
  try {
    let imagesAllowed = false;
    const id = await acp.open(input.nativeSessionId, (capabilities) => {
      if (capabilities?._meta?.antigravity?.systemPrompt?.append !== true)
        throw new Error('Antigravity ACP did not advertise native instruction delivery');
      imagesAllowed = capabilities.promptCapabilities?.image === true;
      const mcp = capabilities.mcpCapabilities;
      return {
        cwd: input.workspace, model: input.model, resume: capabilities.sessionCapabilities?.resume !== undefined,
        mcpServers: (input.acpMcpServers ?? []).filter(({ type }) => type === 'http' ? mcp?.http : type === 'sse' ? mcp?.sse : true),
        meta: { antigravity: { systemPrompt: { append: input.instructions }, enabledTools: preferences.tools } },
      };
    }, signal);
    if (input.messageImagePaths?.length && !imagesAllowed) throw new Error('Antigravity ACP did not advertise image input');
    await writeRecord({ event: 'acp_bound', nativeSessionId: id, nativeInstructions: input.instructions });
    const frozen = readNdjson(process.stdin);
    const packet = await frozen.next();
    if (packet.done || typeof packet.value?.prompt !== 'string') throw new Error('Antigravity ACP frozen input unavailable');
    if (!input.nativeSessionId) {
      const locator = sessionFile(input, id);
      directory(join(input.profileHome, 'bindings'));
      writeFileSync(locator, JSON.stringify({
        v: 1, carrier: 'agy_acp', cliSessionId: id, profileHome: input.profileHome, workspaceRoot: input.workspace,
        model: input.model, agentName: preferences.agentName,
      }), { flag: 'wx', mode: 0o600 });
    }
    const images = (input.messageImagePaths ?? []).map((path) => {
      const mimeType = mimeTypes[extname(path).toLowerCase()];
      if (!mimeType) throw new Error('Antigravity ACP image format unavailable');
      return { type: 'image', mimeType, data: readFileSync(path).toString('base64') };
    });
    const mcpNames = (input.acpMcpServers ?? []).map(({ name }) => name);
    process.argv.push('--effect-runtime=' + input.effectGuard);
    let effectGuard;
    const permission = async (_id, request) => {
      const denied = { outcome: 'cancelled' };
      const allow = request.options?.find(({ kind }) => kind === 'allow_once')?.optionId;
      const { toolCall: call } = request;
      if (!allow || !call?.rawInput) return denied;
      if (call._meta?.mcp) {
        return !input.readOnly && mcpNames.includes(call._meta.mcp.server)
          ? { outcome: 'selected', optionId: allow } : denied;
      }
      const name = call.title?.replace(/^Run /, '').replace(/\?$/, '');
      if (!preferences.tools.includes(name)) return denied;
      const guard = await (effectGuard ??= import(new URL('../assets/agy-native-effect-guard.mjs', import.meta.url).href));
      const paths = new Set(targetKeys.filter((key) => Object.hasOwn(call.rawInput, key)).map((key) => call.rawInput[key]));
      const [target] = paths;
      if (paths.size !== 1 || typeof target !== 'string' || !guard.isPhysicalTargetWithinWorkspace(target, input.workspace, input.workspace))
        return denied;
      const decision = await guard.decideAgyNativeHookPayload({
        conversationId: id,
        toolCall: {
          id: call.toolCallId,
          name: ['write_file', 'create_file'].includes(name) ? 'write_to_file' : name === 'edit_file' ? 'replace_file_content' : name,
          args: { ...call.rawInput, TargetFile: target },
        },
        workspacePaths: [input.workspace],
      }, {
        workspaceRoot: input.workspace, profileHome: input.profileHome, readOnly: preferences.readOnly,
        ...(preferences.askUser ? { requireApproval: true, approvalBridgeFile: input.approvalBridgeFile } : {}),
      });
      return decision.decision === 'allow' ? { outcome: 'selected', optionId: allow } : denied;
    };
    for await (const frame of acp.prompt({ prompt: packet.value.prompt, images, permission }, signal))
      await writeRecord({ event: 'acp_frame', frame });
  } finally {
    await acp.release();
  }
}
