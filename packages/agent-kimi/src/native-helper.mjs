import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstatSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { childEnvironment } from '../../acp-runtime-utils/src/child-environment.mjs';
import { readNdjson } from '../../acp-runtime-utils/src/ndjson.mjs';
import { normalizeKimiEvent } from './kimi-events.mjs';
import { runKimiNativeAcp } from './kimi-native-acp.mjs';
import { buildKimiL0AgentFileContent, buildKimiLaunchArguments } from './kimi-native-agent-file.ts';
import { kimiApiEnvironment, kimiNativeConfiguration, readManagedKimiOAuth } from './kimi-native-config.mjs';
import { computeKimiL0Fingerprint, lookupKimiL0Fingerprint, recordKimiL0Fingerprint } from './kimi-native-fingerprints.ts';
import { ensureKimiSecretHooks } from './kimi-native-secret-hooks.ts';
import { captureKimiLedgerBoundary, readKimiTurnOutcome } from './kimi-native-turn-ledger.ts';
import { prepareScopedKimiAcp } from './kimi-scoped-acp.mjs';
import {
  inspectKimiWorkspace, openKimiWorkspaceCarrier, selectKimiLegacyAcpHome, shouldUseKimiWorkspace,
} from './kimi-workspace-carrier.mjs';
import { kimiWorkspaceMcpName, kimiWorkspaceReaderId, serveKimiWorkspaceRead } from './kimi-workspace-mcp.ts';

const nativeId = /^(?:session_)?[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

function inspect(input, usesInstructions = true) {
  const { profileHome, role, nativeConfigurationHome, nativeSessionId, accountMode } = input;
  const { model, observedModel, effort } = kimiNativeConfiguration(input);
  const oauth = accountMode === 'oauth' ? readManagedKimiOAuth(input.accountHome, model) : undefined;
  const l0 = usesInstructions ? computeKimiL0Fingerprint(input.instructions) : undefined;
  const defaultHome = accountMode === 'native' ? nativeConfigurationHome : profileHome;
  if (nativeSessionId) {
    if (!nativeId.test(nativeSessionId)) throw new Error('Kimi resume identity unavailable');
    const bound = lookupKimiL0Fingerprint(profileHome, role, nativeSessionId) ??
      lookupKimiL0Fingerprint(defaultHome, role, nativeSessionId);
    if (bound !== l0) return { model, effort, sessionFingerprint: bound, nativeSessionId };
    if (oauth) {
      const versionFile = join(profileHome, 'oauth-session-versions', nativeSessionId);
      const version = lstatSync(versionFile, { throwIfNoEntry: false });
      if (!version?.isFile() || version.isSymbolicLink() || readFileSync(versionFile, 'utf8') !== oauth.credentialVersion)
        return { model, effort };
    }
  }
  return { oauth, model, observedModel, effort, defaultHome, nativeSessionId, sessionFingerprint: nativeSessionId ? l0 : undefined };
}

function privateDirectory(path) {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) mkdirSync(path, { mode: 0o700 });
  else if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error('Kimi profile directory unavailable');
}

async function writeRecord(value) {
  if (!process.stdout.write(JSON.stringify(value) + '\n')) await once(process.stdout, 'drain');
}

function prepareMailbox(input, setup, materializeAgent = true, workspaceRead) {
  const { profileHome, accountMode, runHome, nativeSessionId, scopedMemberMcp } = input;
  const profileMcp = scopedMemberMcp ?? workspaceRead;
  const tools = scopedMemberMcp ? ['mcp__' + scopedMemberMcp.name + '__*']
    : workspaceRead ? ['select_tools', kimiWorkspaceReaderId] : undefined;
  const skillsDirectory = join(profileHome, 'skills');
  privateDirectory(skillsDirectory);
  if (accountMode !== 'native') {
    if (setup.oauth) {
      const credentials = join(profileHome, 'credentials');
      const current = lstatSync(credentials, { throwIfNoEntry: false });
      if (!current) symlinkSync(setup.oauth.credentialDir, credentials, process.platform === 'win32' ? 'junction' : 'dir');
      if (realpathSync(credentials) !== setup.oauth.credentialDir) throw new Error('Kimi account credential scope changed');
    }
    const configPath = join(profileHome, 'config.toml');
    const previous = lstatSync(configPath, { throwIfNoEntry: false });
    if (previous && (!previous.isFile() || previous.isSymbolicLink() || previous.nlink !== 1))
      throw new Error('Kimi launch profile config is unsafe');
    const config = [
      ...(setup.oauth ? ['default_model = ' + JSON.stringify(setup.model)] : []),
      'auto_session_title = false', 'merge_all_available_skills = false',
      'builtin_product_skills = false', 'telemetry = false',
      ...(tools ? ['[tools]', 'enabled = ' + JSON.stringify(tools)] : []),
      '[mcp]', 'default_deferred = true',
      '[experimental]', 'tool-select = true', '', setup.oauth?.launchConfig ?? '',
    ].join('\n');
    writeFileSync(configPath, config, { mode: 0o600 });
  }
  if (profileMcp) {
    const { name, ...server } = profileMcp;
    writeFileSync(join(profileHome, 'mcp.json'), JSON.stringify({ mcpServers: { [name]: server } }), { mode: 0o600 });
    writeFileSync(join(profileHome, 'tui.toml'), '[upgrade]\nauto_install = false\n', { mode: 0o600 });
  }
  const instructions = tools
    ? [
        '---', 'name: ' + JSON.stringify('member-' + input.role), 'description: Host-approved member identity and tools',
        'tools: ' + JSON.stringify(tools), 'subagents: []', '---', '', input.instructions, '',
      ].join('\n')
    : buildKimiL0AgentFileContent({
    catId: input.role, displayName: input.brand.displayName,
    l0: input.instructions, additionalSystemPrompt: input.systemPrompt,
  });
  const agentFile = materializeAgent && !nativeSessionId ? join(runHome, 'agent.md') : undefined;
  if (agentFile) writeFileSync(agentFile, instructions, { mode: 0o600, flag: 'wx' });
  return { agentFile, skillsDirectory, instructions };
}

async function startPrint(input, setup) {
  const { profileHome, accountMode, workspace, role, nativeSessionId, messageImagePaths = [], scopedMemberMcp } = input;
  const cwd = scopedMemberMcp ? process.cwd() : workspace;
  const fingerprint = computeKimiL0Fingerprint(input.instructions);
  if (nativeSessionId && (setup.nativeSessionId !== nativeSessionId || setup.sessionFingerprint !== fingerprint))
    throw new Error('Kimi saved identity is unavailable');
  const workspaceRead = accountMode !== 'native' && !scopedMemberMcp &&
    input.workspaceMcpStaged && !input.mcpConfiguration ? {
      name: kimiWorkspaceMcpName,
      command: process.execPath,
      args: [fileURLToPath(import.meta.url), 'workspace-read', workspace],
      deferred: true,
    } : undefined;
  const prepared = prepareMailbox(input, setup, true, workspaceRead);
  if (input.secretHook) await ensureKimiSecretHooks(join(setup.defaultHome, 'config.toml'), input.secretHook);
  const hints = messageImagePaths.map((path) => '[Local image path: ' + path + ']');
  const promptSuffix = hints.length ? '\n\n' + hints.join('\n') : undefined;
  const message = input.prompt + (promptSuffix ?? '');
  await writeRecord({
    event: 'print_prepared',
    nativeInstructions: prepared.agentFile ? prepared.instructions : undefined,
    promptSuffix,
    nativeModel: setup.observedModel || undefined,
    nativeEffort: setup.effort,
    ...((scopedMemberMcp ?? workspaceRead) && { declaredServerNames: [(scopedMemberMcp ?? workspaceRead).name] }),
    credentialVersion: setup.oauth?.credentialVersion,
  });
  const stdin = readNdjson(process.stdin);
  const { value, done } = await stdin.next();
  await stdin.return();
  if (done || value?.prompt !== input.prompt) throw new Error('Kimi frozen first input unavailable');
  const apiEnv = accountMode === 'api_key'
    ? kimiApiEnvironment(process.env.KIMI_MODEL_API_KEY, process.env.KIMI_MODEL_BASE_URL, setup.model)
    : undefined;
  const env = childEnvironment(process.env);
  delete env.AGENT_ADAPTER_INPUT_FILE;
  const { args } = buildKimiLaunchArguments({
    prompt: message, resumeSessionId: nativeSessionId, agentFile: prepared.agentFile,
    imageAccessDirs: [...new Set(messageImagePaths.map(dirname))], skillsDirectory: prepared.skillsDirectory,
    model: accountMode === 'api_key' ? undefined : setup.model || undefined,
    cliConfigArgs: input.cliConfigArgs,
  });
  const boundary = nativeSessionId
    ? await captureKimiLedgerBoundary({ shareDir: setup.defaultHome, cwd, sessionId: nativeSessionId })
    : { size: 0 };
  const child = spawn(input.command, [...input.args, ...args], {
    cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'],
    env: {
      ...env, ...apiEnv, KIMI_CODE_HOME: setup.defaultHome, KIMI_CODE_EXPERIMENTAL_FLAG: '1',
      ...(input.workspaceMcpStaged || scopedMemberMcp ? { KIMI_CODE_TRUST_WORKSPACE: '1' } : {}),
      KIMI_CODE_BUILTIN_PRODUCT_SKILLS: '0', KIMI_CODE_BACKGROUND_KEEP_ALIVE_ON_EXIT: '0', KIMI_DISABLE_TELEMETRY: '1',
      ...(setup.effort === undefined ? {} : { KIMI_MODEL_THINKING_EFFORT: setup.effort }),
    },
  });
  const closed = once(child, 'close');
  void closed.catch(() => undefined);
  let observed = nativeSessionId;
  for await (const line of createInterface(child.stdout)) {
    if (!line.trim()) continue;
    let value;
    try { value = JSON.parse(line); } catch { value = { line }; }
    const id = normalizeKimiEvent(value).sessionId;
    if (id && (!nativeId.test(id) || (observed && observed !== id))) throw new Error('Kimi returned a different conversation');
    if (id && !observed) {
      observed = id;
      if (!scopedMemberMcp) {
        recordKimiL0Fingerprint(profileHome, role, id, fingerprint);
        if (setup.defaultHome !== profileHome) recordKimiL0Fingerprint(setup.defaultHome, role, id, fingerprint);
      }
    }
    await writeRecord({ event: 'print_frame', value });
  }
  const [code] = await closed;
  if (observed && setup.oauth && code === 0) {
    const versions = join(profileHome, 'oauth-session-versions');
    privateDirectory(versions);
    const pointer = join(versions, observed);
    const current = lstatSync(pointer, { throwIfNoEntry: false });
    if (current && (!current.isFile() || current.isSymbolicLink())) throw new Error('Kimi managed binding is unsafe');
    writeFileSync(pointer, readManagedKimiOAuth(input.accountHome, setup.model).credentialVersion, { mode: 0o600 });
  }
  const outcome = observed && boundary
    ? await readKimiTurnOutcome({ shareDir: setup.defaultHome, cwd, sessionId: observed, boundary })
    : undefined;
  if (outcome?.kind === 'failed') await writeRecord({ event: 'print_failure', failure: outcome.failure });
  process.exitCode = code ?? 1;
}

async function main() {
  const mode = process.argv[2];
  if (mode === 'workspace-read') return serveKimiWorkspaceRead(process.argv[3]);
  const path = process.env.AGENT_ADAPTER_INPUT_FILE;
  if (!path) throw new Error('Kimi helper input unavailable');
  const input = JSON.parse(readFileSync(path, 'utf8'));
  if (mode === 'scope-acp-inspect' || mode === 'scope-acp-turn') {
    const workspace = prepareScopedKimiAcp(input, mode === 'scope-acp-turn');
    if (mode === 'scope-acp-inspect') {
      await writeRecord({ event: 'acp_session', scopedMember: true });
      return;
    }
    await runKimiNativeAcp(input, { model: workspace.modelAlias, observedModel: workspace.model }, 'turn', writeRecord, workspace);
    return;
  }
  if (mode === 'scope-inspect' || mode === 'scope-turn') {
    if (input.accountMode !== 'api_key' || input.nativeSessionId ||
        !/^[a-z0-9_.-]{1,120}$/i.test(input.scopedMemberMcp?.name ?? ''))
      throw new Error('Kimi scoped member launch unavailable');
    if (mode === 'scope-inspect') {
      await writeRecord({ event: 'print_session', scopedMember: true });
      return;
    }
    const privateInput = { ...input, profileHome: input.runHome };
    await startPrint(privateInput, inspect(privateInput));
    return;
  }
  if (mode === 'inspect') {
    const setup = inspect(input);
    if (shouldUseKimiWorkspace(input) && (!input.nativeSessionId || !setup.sessionFingerprint) &&
        inspectKimiWorkspace(input, setup)) {
      await writeRecord({ event: 'print_session', nativeSessionId: input.nativeSessionId, workspaceCarrier: true });
      return;
    }
    await writeRecord({
      event: 'print_session', nativeSessionId: setup.nativeSessionId, sessionFingerprint: setup.sessionFingerprint,
      credentialVersion: setup.oauth?.credentialVersion,
    });
    return;
  }
  if (mode === 'acp-workspace-turn') {
    const setup = inspect({ ...input, nativeSessionId: undefined });
    const workspaceCarrier = await openKimiWorkspaceCarrier(input, setup);
    await runKimiNativeAcp(input, setup, 'turn', writeRecord, workspaceCarrier);
    return;
  }
  if (mode === 'acp-check' || mode === 'acp-turn' || mode === 'acp-fork') {
    const usesInstructions = mode !== 'acp-fork';
    const setup = inspect({ ...input, nativeSessionId: undefined }, usesInstructions);
    if (mode === 'acp-check' && !input.nativeSessionId) {
      await writeRecord({ event: 'acp_session' });
      return;
    }
    if (input.nativeSessionId && !nativeId.test(input.nativeSessionId)) throw new Error('Kimi ACP ID unavailable');
    if (input.nativeSessionId) {
      const print = inspect(input, usesInstructions);
      if (print.sessionFingerprint) {
        if (mode !== 'acp-check') throw new Error('Kimi conversation belongs to Print');
        await writeRecord({
          event: 'acp_session', print: true, nativeSessionId: print.nativeSessionId,
          sessionFingerprint: print.sessionFingerprint, credentialVersion: print.oauth?.credentialVersion,
        });
        return;
      }
    }
    const profileHome = selectKimiLegacyAcpHome(input);
    const privateInput = { ...input, profileHome };
    if (input.accountMode !== 'native') setup.defaultHome = profileHome;
    if (usesInstructions && profileHome !== input.accountHome) prepareMailbox(privateInput, setup, false);
    await runKimiNativeAcp(privateInput, setup, mode.slice(4), writeRecord);
    return;
  }
  const setup = inspect(input);
  if (mode !== 'turn') throw new Error('Kimi helper action unavailable');
  await startPrint(input, setup);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(async (error) => {
    if (process.argv[2]?.includes('acp')) {
      const stage = error.code === 'KIMI_ACP_CLOSE' ? 'session_close' : error.code === 'KIMI_ACP_EXIT' ? 'native_exit' : 'request';
      await writeRecord({ event: 'acp_rejected', stage });
    } else {
      await writeRecord({ event: 'print_rejected' });
    }
    process.exitCode = 1;
  });
}
