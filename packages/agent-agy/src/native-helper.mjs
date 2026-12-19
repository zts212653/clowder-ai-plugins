import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { readNdjson } from '../../acp-runtime-utils/src/ndjson.mjs';
import { inspectAgyAcp, readAgyAcpHistory, runAgyAcpHelper } from './native-acp-helper.mjs';
import { materializeAgyNativeAgentFile } from './native-cli/agy-native-agent-file.ts';
import { prepareAgyNativeKeychain } from './native-cli/agy-native-keychain.ts';
import { buildAgyNativePolicy, discoverAdmittedWorkspaceCustomizations, preflightAgyNativeWorkspace } from './native-cli/agy-native-policy.ts';
import { createAgyNativeRunProfile } from './native-cli/agy-native-run-profile.ts';
import { materializeAgyNativeSettings } from './native-cli/agy-native-settings.ts';
import { materializeAgyNativeSkills, retireAgyNativeLegacySkillAlias } from './native-cli/agy-native-skills.ts';
import { canonicalNativePath, isNativeLink, sameNativePath } from './native-cli/path-links.ts';
import {
  escapePowerShellSingleQuotedLiteral,
  windowsPowerShellPath,
} from './native-cli/native-file-security.ts';

const nativeKey = /^[a-z0-9][a-z0-9_-]{0,199}$/i;

function bindingPath(profileHome, sessionId, create = false) {
  if (!nativeKey.test(sessionId)) throw new Error('Invalid Antigravity conversation');
  const root = join(dirname(dirname(profileHome)), 'bindings');
  const directory = lstatSync(root, { throwIfNoEntry: false });
  if (directory && (!directory.isDirectory() || isNativeLink(root, directory)))
    throw new Error('Antigravity binding directory is unsafe');
  if (!directory && create) mkdirSync(root, { mode: 0o700 });
  const file = join(root, createHash('sha256').update(sessionId).digest('hex'));
  const entry = lstatSync(file, { throwIfNoEntry: false });
  if (entry && (!entry.isFile() || isNativeLink(file, entry))) throw new Error('Antigravity binding is unsafe');
  return { file, exists: Boolean(entry) };
}

function hasBinding(profileHome, sessionId) {
  const { file, exists } = bindingPath(profileHome, sessionId);
  return exists && /^[a-f0-9]{64}$/.test(readFileSync(file, 'utf8'));
}

function verifyLogin(directory) {
  const file = join(directory, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || isNativeLink(file, stat) || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0))
    throw new Error('Antigravity account login unavailable');
  const { auth_method: method, token } = JSON.parse(readFileSync(file, 'utf8'));
  const expiresAt = Date.parse(token?.expiry);
  if (
    method !== 'consumer' || typeof token?.access_token !== 'string' || !token.access_token ||
    !Number.isFinite(expiresAt) ||
    (expiresAt <= Date.now() && (typeof token.refresh_token !== 'string' || !token.refresh_token))
  ) throw new Error('Antigravity account login unavailable');
}

function resolveProfile(input) {
  const { executionPreferences = {}, profileSettings: fields, workspace, fileAccount, readOnly } = input;
  const firstParty = executionPreferences.clientId === 'google' &&
    (!executionPreferences.carrier || executionPreferences.carrier === 'cli');
  const saved = fields['agyProfile.enabled'] && fields['agyProfile.carrier'] === 'native' && fields['agyProfile.model'];
  if (firstParty && !saved &&
      (fields['agyProfile.enabled'] !== undefined || /(?:^|[/\\])gemini(?:\.(?:cmd|exe|bat|ps1))?$/i.test(fields['cli.command'] ?? '') || !fileAccount))
    throw new Error('AGY_NATIVE_SETUP_REQUIRED');
  if (!fileAccount && (!firstParty || !executionPreferences.nativeAuthentication))
    throw new Error('AGY_NATIVE_SETUP_REQUIRED');
  if (!firstParty && !readOnly) throw new Error('Antigravity account scope requires read-only mode');
  if (fileAccount) verifyLogin(fileAccount.directory);
  const approval = fields.executionApproval === 'ask_user' || executionPreferences.workspaceWriteApproval === 'ask_user';
  const autoApprove = Boolean(saved && fields['agyProfile.autoApprove'] && !readOnly && !approval);
  const trusted = fields['agyProfile.trustedWorkspaces'] ?? [workspace];
  if (!autoApprove && !trusted.some((path) => {
    if (!isAbsolute(path) || !lstatSync(path, { throwIfNoEntry: false })) return false;
    return sameNativePath(canonicalNativePath(path), canonicalNativePath(workspace));
  })) throw new Error('Antigravity workspace is outside the operator trusted workspace list');
  return { autoApprove, fields };
}

function modelAndEffort(model, override, preferences = {}) {
  const suffix = /-(low|medium|high|xhigh|max)$/i.exec(model);
  const inherited = suffix?.[1].toLowerCase() ?? 'high';
  const base = model.toLowerCase().replace(/-(?:low|medium|high|xhigh|max)$/, '');
  const allowed = /^gemini-4-(?:hydrogen|neon)/.test(base) ? ['low', 'medium', 'high', 'xhigh']
    : /^gemini-3\.1-pro/.test(base) ? ['low', 'high']
    : /^gemini-(?:4-(?:carbon|argon)|3\.[5678]-flash(?:-|$))/.test(base) ? ['low', 'medium', 'high'] : [];
  const member = (preferences.effortSource === 'member' || preferences.configurationSource === 'native_tool')
    ? preferences.effort?.trim().toLowerCase() : undefined;
  const effort = allowed.includes(override) ? override : allowed.includes(member) ? member : undefined;
  const effectiveModel = suffix && effort && effort !== inherited ? model.slice(0, -suffix[0].length) + '-' + effort : model;
  return { effectiveModel, effort };
}

function installGuard({ profileHome, fileAccount, workspace, runHome, hostHome, effectGuard, approvalBridgeFile, readOnly }, allowWrites) {
  const script = fileURLToPath(new URL('../assets/agy-native-effect-guard.mjs', import.meta.url));
  const requireApproval = !readOnly && (approvalBridgeFile || allowWrites);
  const args = [
    process.execPath, script, hostHome, readOnly ? 'read-only' : 'normal', profileHome, workspace,
    '--effect-runtime=' + effectGuard,
    ...(fileAccount ? ['--credential-home=' + fileAccount.directory] : []),
    ...(requireApproval ? ['--require-approval'] : []),
    ...(allowWrites ? ['--allow-workspace-writes'] : []),
    ...(approvalBridgeFile ? ['--approval-bridge-file=' + approvalBridgeFile] : []),
  ];
  const command = (() => {
    if (process.platform !== 'win32') return args.map((value) => "'" + value.replaceAll("'", "'\"'\"'") + "'").join(' ');
    const script = '& ' + args.map(escapePowerShellSingleQuotedLiteral).join(' ') + '; exit $LASTEXITCODE';
    const psExe = windowsPowerShellPath();
    const quoted = /\s/.test(psExe) ? '"' + psExe + '"' : psExe;
    return quoted + ' -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ' +
      Buffer.from(script, 'utf16le').toString('base64');
  })();
  const hooks = {
    'cat-cafe-native-effect': {
      PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command, timeout: approvalBridgeFile ? 1800 : 5 }] }],
      PostToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command, timeout: 5 }] }],
    },
  };
  writeFileSync(join(runHome, '.gemini', 'config', 'hooks.json'), JSON.stringify(hooks, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
}

function writeMcpConfiguration(runHome, mcpConfiguration) {
  const pluginNames = new Set(mcpConfiguration?.pluginServerNames ?? []);
  const servers = new Map();
  for (const [name, entry] of Object.entries(mcpConfiguration?.mcpServers ?? {})) {
    const managed = pluginNames.has(name);
    let alias = name;
    if (managed) {
      const contribution = name.split('__').at(-1).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 4) || 'plug';
      const digest = createHash('sha256').update(name).digest('base64url').slice(0, 10);
      alias = `p_${contribution}_${digest}`;
    }
    // The managed alias wins even when the workspace entry comes first.
    if (!managed && servers.has(alias)) continue;
    if (entry.type === 'http' && typeof entry.url === 'string') {
      const { type, url, ...rest } = entry;
      servers.set(alias, { ...rest, serverUrl: url });
    } else servers.set(alias, entry);
  }
  writeFileSync(
    join(runHome, '.gemini', 'config', 'mcp_config.json'),
    JSON.stringify({ mcpServers: Object.fromEntries(servers) }, null, 2) + '\n',
    { flag: 'wx', mode: 0o600 },
  );
}

async function writeRecord(value) {
  if (!process.stdout.write(JSON.stringify(value) + '\n')) await once(process.stdout, 'drain');
}

async function runTurn(input, profile) {
  const { profileHome, runHome, hostHome, role, model, workspace, fileAccount, readOnly, nativeSessionId } = input;
  const { autoApprove, fields } = profile;
  if (nativeSessionId && !hasBinding(profileHome, nativeSessionId)) throw new Error('Antigravity conversation unavailable');
  if (!fileAccount) await prepareAgyNativeKeychain({ profileHome, hostHome });
  const { effectiveModel, effort } = modelAndEffort(model, input.reasoningEffortOverride, input.executionPreferences);
  const allowWrites = !readOnly && fields['agyProfile.allowWorkspaceWrites'] === true;
  const policy = buildAgyNativePolicy({
    workspaceRoot: workspace, autoApprove, readOnly, allowWorkspaceWrites: allowWrites,
    interactiveApproval: Boolean(input.approvalBridgeFile) && !autoApprove,
  });
  const allowWorkspaceExecutableConfig = !readOnly && fields['agyProfile.allowWorkspaceExecutableConfig'] === true;
  const customizations = discoverAdmittedWorkspaceCustomizations(workspace, { allowWorkspaceExecutableConfig });
  const defaultAgent = autoApprove && customizations.customizationEntries.length === 0;
  const run = createAgyNativeRunProfile(profileHome, runHome, fileAccount?.directory);
  materializeAgyNativeSettings({
    profileHome, hostHome, model: effectiveModel, policy: buildAgyNativePolicy({ workspaceRoot: workspace }),
    retainTrustedWorkspaces: true, tolerateUnknownKeys: true,
  });
  retireAgyNativeLegacySkillAlias(profileHome);
  mkdirSync(join(runHome, '.gemini', 'antigravity-cli'), { mode: 0o700 });
  const settingsPath = materializeAgyNativeSettings({ profileHome: runHome, hostHome, model: effectiveModel, policy });
  const agent = materializeAgyNativeAgentFile({
    profileHome: runHome, catId: role, systemPrompt: input.instructions, brand: input.brand, autoApprove,
    readOnly, defaultAgent, workspaceRoot: workspace, tools: policy.agentTools,
  });
  if (!preflightAgyNativeWorkspace(workspace, { hostAgentName: agent.agentName, allowWorkspaceExecutableConfig }).ok)
    throw new Error('Antigravity workspace executable configuration is not admitted');
  installGuard(autoApprove ? { ...input, approvalBridgeFile: undefined } : input, allowWrites);
  writeMcpConfiguration(runHome, readOnly ? undefined : input.mcpConfiguration);
  const skillDirectories = materializeAgyNativeSkills({
    profileHome: runHome, workspace, candidates: input.skillMounts, canonicalOnly: true,
    includeWorkspaceAgentsSkills: defaultAgent,
  });
  const cwd = realpathSync('.');
  await writeRecord({
    event: 'launch_prepared', cwd, model: effectiveModel, permissionMode: policy.permissionMode,
    agentName: defaultAgent ? undefined : agent.agentName, nativeInstructions: agent.nativeInstructionBody,
  });
  const env = { ...process.env };
  delete env.AGENT_ADAPTER_INPUT_FILE;
  const child = spawn(input.command, [
    ...input.args, '--gemini_dir=' + run.geminiDir, '--app_data_dir=' + run.appDataDir,
    ...(!defaultAgent ? [workspace, ...skillDirectories].flatMap((root) => ['--add-dir', root]) : []),
    ...policy.cliArgs, '--settings', settingsPath,
    ...(!defaultAgent ? ['--agent', agent.agentName] : []), '--model', effectiveModel,
    ...(effort ? ['--effort', effort] : []), '--input-format', 'stream-json', '--output-format', 'stream-json',
    ...(nativeSessionId ? ['--conversation', nativeSessionId] : []),
  ], {
    cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
    env: {
      ...env, TERM: 'dumb', AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      GEMINI_HOME: fileAccount ? run.geminiDir : join(profileHome, '.gemini'),
      CAT_CAFE_RUNTIME_ROOT: input.hostRuntimeRoot, CAT_CAFE_NATIVE_TOOL_HOME: hostHome,
      CAT_CAFE_NATIVE_NONINTERACTIVE_GIT: '1', GCM_INTERACTIVE: 'never', GIT_ASKPASS: 'false',
      ...(fileAccount ? {
        HOME: run.home,
        ...(process.platform === 'win32' && { USERPROFILE: run.home }),
        SSH_TTY: 'cat-cafe-file-auth',
      } : {}),
    },
  });
  const closed = once(child, 'close');
  void closed.catch(() => undefined);
  let first = true;
  for await (const record of readNdjson(child.stdout)) {
    await writeRecord(record);
    if (first && record.event === 'init') {
      first = false;
      // The Host releases its frozen input after the Worker verifies init and records F299.
      // Write the matching historical sidecar before forwarding that input to the native CLI.
      const chunks = process.stdin[Symbol.asyncIterator]();
      const initial = await chunks.next();
      if (!initial.done && !nativeSessionId) {
        const { file, exists } = bindingPath(profileHome, record.conversation_id, true);
        if (exists) throw new Error('Antigravity replaced its fresh conversation');
        writeFileSync(file, agent.l0Hash, { flag: 'wx', mode: 0o600 });
      }
      if (!initial.done) child.stdin.write(initial.value);
      for await (const chunk of { [Symbol.asyncIterator]: () => chunks }) child.stdin.write(chunk);
      child.stdin.end();
    }
  }
  const [code] = await closed;
  process.exitCode = code ?? 1;
}

async function main() {
  const inputPath = process.env.AGENT_ADAPTER_INPUT_FILE;
  if (!inputPath) throw new Error('Antigravity helper input unavailable');
  const input = JSON.parse(readFileSync(inputPath, 'utf8'));
  if (process.argv[2] === 'acp-inspect') return writeRecord(inspectAgyAcp(input));
  if (process.argv[2] === 'acp-turn') return runAgyAcpHelper(input, writeRecord);
  if (process.argv[2] === 'acp-history') return writeRecord(await readAgyAcpHistory(input));
  const profile = resolveProfile(input);
  if (process.argv[2] === 'inspect') {
    const { profileHome, nativeSessionId } = input;
    if (nativeSessionId && !hasBinding(profileHome, nativeSessionId)) throw new Error('Antigravity conversation unavailable');
    await writeRecord({ event: 'binding', nativeSessionId });
  } else if (process.argv[2] === 'turn') await runTurn(input, profile);
  else throw new Error('Antigravity helper mode unavailable');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(async (error) => {
    const code = error.message === 'AGY_NATIVE_SETUP_REQUIRED' ? 'AGY_NATIVE_SETUP_REQUIRED' : 'native_launch_unavailable';
    await writeRecord({ event: 'launch_failed', code });
    process.exitCode = 1;
  });
}
