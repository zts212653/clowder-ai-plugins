import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { childEnvironment } from '../../acp-runtime-utils/src/child-environment.mjs';
import { readNdjson } from '../../acp-runtime-utils/src/ndjson.mjs';
import { createAcpStdioRpc } from '../../acp-runtime-utils/src/stdio-rpc.mjs';
import { kimiApiEnvironment } from './kimi-native-config.mjs';
import { captureKimiLedgerBoundary, readKimiTurnOutcome } from './kimi-native-turn-ledger.ts';

const nativeIdPattern = /^(?:session_)?[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const mimeTypes = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
const denied = { outcome: 'cancelled' };

async function nativeMcpIsEmpty(workspace, home) {
  const stat = (path) => lstat(path).catch((error) => { if (error.code !== 'ENOENT') throw error; });
  if (await stat(join(workspace, '.kimi-code', 'mcp.json'))) return false;
  let root = workspace;
  for (let current = workspace; dirname(current) !== current; current = dirname(current)) {
    const marker = await stat(join(current, '.git'));
    if (!marker) continue;
    if (marker.isSymbolicLink() || (!marker.isDirectory() && !marker.isFile())) return false;
    root = current;
    break;
  }
  for (const file of new Set([join(home, 'mcp.json'), join(root, '.mcp.json'), join(workspace, '.mcp.json')])) {
    const info = await stat(file);
    if (!info) continue;
    if (!info.isFile() || info.isSymbolicLink() || info.size > 1024 * 1024 || await realpath(file) !== file)
      return false;
    const body = await readFile(file, 'utf8');
    if (body.trim() && Object.keys(JSON.parse(body).mcpServers ?? {}).length) return false;
  }
  return true;
}

async function approval(input, request, signal) {
  if (input.readOnly) return denied;
  const choices = request.options ?? [];
  const selected = (kind) => {
    const option = choices.find(({ kind: choice }) => choice === kind);
    return option ? { outcome: 'selected', optionId: option.optionId } : denied;
  };
  if (input.executionPreferences?.workspaceWriteApproval !== 'ask_user') return selected('allow_once');
  if (!input.approvalBridgeFile) return denied;
  const { url, token } = JSON.parse(await readFile(input.approvalBridgeFile, 'utf8'));
  const call = request.toolCall;
  const response = await fetch(url, {
    method: 'POST',
    signal,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      token, conversationId: request.sessionId, callId: call?.toolCallId,
      toolName: call?.title ?? call?.kind, args: call?.rawInput, cwd: input.workspace,
      choiceIds: choices.map(({ kind }) => kind),
    }),
  });
  if (!response.ok) return denied;
  const value = await response.json();
  return selected(value.decisionId ?? (value.approved ? 'allow_once' : 'reject_once'));
}

export async function runKimiNativeAcp(input, setup, mode, send, workspaceCarrier) {
  const cwd = workspaceCarrier?.cwd ?? input.workspace;
  const shareDir = workspaceCarrier?.shareDir ?? setup.defaultHome;
  const deadline = AbortSignal.timeout(10 * 60_000);
  const timeout = workspaceCarrier?.signal ? AbortSignal.any([workspaceCarrier.signal, deadline]) : deadline;
  const api = input.accountMode === 'api_key'
    ? kimiApiEnvironment(process.env.KIMI_MODEL_API_KEY, process.env.KIMI_MODEL_BASE_URL, setup.model) : undefined;
  const env = childEnvironment(process.env);
  delete env.AGENT_ADAPTER_INPUT_FILE;
  const isolatedHome = workspaceCarrier?.cwd ?? (input.accountMode === 'native' ? undefined : input.profileHome);
  const child = spawn(input.command, input.registeredAcp ? input.args : [...input.args, 'acp'], {
    cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
    env: {
      ...env,
      ...api,
      ...(isolatedHome ? Object.fromEntries(
        ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP'].map((name) => [name, isolatedHome]),
      ) : {}),
      KIMI_CODE_HOME: shareDir,
      KIMI_CODE_BACKGROUND_KEEP_ALIVE_ON_EXIT: '0',
      KIMI_DISABLE_TELEMETRY: '1',
      NO_PROXY: '127.0.0.1,localhost',
      ...(workspaceCarrier?.scopedServerName ? { KIMI_CODE_TRUST_WORKSPACE: '1' } : {}),
      ...(setup.effort ? { KIMI_MODEL_THINKING_EFFORT: setup.effort } : {}),
      ...(input.contextWindowTokens > 0 ? { KIMI_MODEL_MAX_CONTEXT_SIZE: String(input.contextWindowTokens) } : {}),
    },
  });
  const exited = once(child, 'exit');
  void exited.catch(() => undefined);
  let id = input.nativeSessionId;
  let prompting = false;
  let finishUsage;
  let updates = Promise.resolve();
  const rpc = createAcpStdioRpc({
    stdout: child.stdout, stderr: [],
    write: (bytes) => new Promise((resolve, reject) => child.stdin.write(bytes, (error) => error ? reject(error) : resolve())),
  }, {
    closedMessage: 'Kimi ACP process closed',
    requestError: () => new Error('Kimi ACP rejected the request'),
    onPermission(requestId, request, respond, close) {
      const decision = prompting && request.sessionId === id
        ? workspaceCarrier?.permission(requestId, request) ?? approval(input, request, timeout)
        : denied;
      void Promise.resolve(decision).then(respond, () => respond(denied)).catch(close);
    },
    onNotification(method, params) {
      if (method === 'session/update' && params?.sessionId === id &&
          (prompting || (finishUsage && params.update?.sessionUpdate === 'usage_update'))) {
        updates = updates.then(() => send({ event: 'acp_frame', frame: { kind: 'update', update: params } }));
        finishUsage?.();
      }
    },
  });
  try {
    const { agentCapabilities } = await rpc.request('initialize', { protocolVersion: 1 }, timeout);
    if (workspaceCarrier?.server && agentCapabilities?.mcpCapabilities?.http !== true)
      throw new Error('Kimi workspace MCP transport unavailable');
    const mcpServers = workspaceCarrier ? (workspaceCarrier.server ? [workspaceCarrier.server] : []) : (input.acpMcpServers ?? []);
    const exact = id;
    const forkable = input.accountMode === 'native' && !workspaceCarrier &&
      input.profileSettings?.mcpSupport === false && mcpServers.length === 0 &&
      Boolean(agentCapabilities?.sessionCapabilities?.fork) && await nativeMcpIsEmpty(cwd, shareDir);
    const marker = (session) => join(input.profileHome, 'fork-sources', session);
    const owner = JSON.stringify([input.accountRevision, input.profileOwner?.userId, input.profileOwner?.threadId, cwd]);
    if (mode === 'fork' && (!exact || !forkable || await readFile(marker(exact), 'utf8') !== owner))
      throw new Error('Kimi ACP fork is outside its admitted source');
    const params = { cwd, mcpServers };
    const opened = exact
      ? await rpc.request('session/load', { ...params, sessionId: exact }, timeout)
      : await rpc.request('session/new', params, timeout);
    id = opened?.sessionId ?? (opened && exact);
    if (!nativeIdPattern.test(id ?? '') || (exact && id !== exact))
      throw new Error('Kimi ACP exact native session unavailable');
    if (workspaceCarrier?.scopedServerName) {
      await rpc.request('session/set_model', { sessionId: id, modelId: workspaceCarrier.modelAlias }, timeout);
    } else if (workspaceCarrier && opened.configOptions?.find(({ id }) => id === 'model')?.currentValue !== setup.model)
      throw new Error('Kimi workspace model changed');
    if (mode === 'check') {
      await send({ event: 'acp_session', nativeSessionId: id });
      return;
    }
    if (mode === 'fork') {
      const result = await rpc.request('session/fork', { ...params, sessionId: id }, timeout);
      if (!nativeIdPattern.test(result?.sessionId ?? '') || result.sessionId === id)
        throw new Error('Kimi ACP fork returned an unexpected session');
      if (agentCapabilities?.sessionCapabilities?.close)
        await rpc.request('session/close', { sessionId: result.sessionId }, timeout);
      await send({ event: 'fork', nativeSessionId: result.sessionId });
      return;
    }
    const paths = input.messageImagePaths ?? [];
    if (paths.length && !agentCapabilities?.promptCapabilities?.image)
      throw new Error('Kimi ACP image input unavailable');
    const images = await Promise.all(paths.map(async (path) => {
      const mimeType = mimeTypes[extname(path).toLowerCase()];
      if (!mimeType) throw new Error('Kimi ACP image format unavailable');
      return { type: 'image', mimeType, data: (await readFile(path)).toString('base64') };
    }));
    const instructions = workspaceCarrier ? workspaceCarrier.instructions : exact ? '' : input.instructions.trim();
    const appendInstructions = workspaceCarrier ? undefined : input.systemPrompt?.trim() || undefined;
    await send({
      event: 'acp_bound', nativeSessionId: id, nativeInstructions: instructions, appendInstructions,
      nativeModel: setup.observedModel, nativeEffort: setup.effort,
      declaredServerNames: workspaceCarrier?.scopedServerName ? [workspaceCarrier.scopedServerName] : mcpServers.map(({ name }) => name),
      forkable: !exact && forkable,
    });
    const frozen = readNdjson(process.stdin);
    const packet = await frozen.next();
    await frozen.return();
    if (packet.done || packet.value?.prompt !== input.prompt) throw new Error('Kimi frozen ACP input unavailable');
    if (!exact) await workspaceCarrier?.bind?.(id);
    if (!exact && forkable) {
      await mkdir(dirname(marker(id)), { recursive: true, mode: 0o700 });
      await writeFile(marker(id), owner, { flag: 'wx', mode: 0o600 });
    }
    const prompt = [!workspaceCarrier && instructions, appendInstructions, packet.value.prompt].filter(Boolean).join('\n\n');
    const ledger = { shareDir, cwd, sessionId: id };
    const boundary = await captureKimiLedgerBoundary(ledger);
    prompting = true;
    const result = await rpc.request('session/prompt', {
      sessionId: id, prompt: [{ type: 'text', text: prompt }, ...images],
    }, timeout);
    prompting = false;
    if (result?.stopReason === 'end_turn') {
      // Kimi emits final context usage asynchronously after replying to session/prompt.
      const usage = Promise.withResolvers();
      finishUsage = usage.resolve;
      await Promise.race([usage.promise, exited, delay(500, undefined, { signal: timeout, ref: false })]);
      finishUsage = undefined;
    }
    await updates;
    let outcome;
    if (result?.stopReason === 'end_turn' && agentCapabilities?.sessionCapabilities?.close) {
      // A descendant may keep stdout open after the native CLI exits. The Host still confirms
      // retirement of the entire Job before the adapter can publish a terminal.
      timeout.throwIfAborted();
      const grace = AbortSignal.any([timeout, AbortSignal.timeout(process.platform === 'win32' ? 10_000 : 2_000)]);
      const flushed = once(child, 'exit', { signal: grace });
      void flushed.catch(() => undefined);
      let retired = false;
      try {
        await rpc.request('session/close', { sessionId: id }, grace);
        child.stdin.end();
        await flushed;
      } catch (error) {
        timeout.throwIfAborted();
        const timedOut = grace.aborted && (error === grace.reason || error.cause === grace.reason);
        if (process.platform === 'win32' && timedOut && boundary)
          outcome = await readKimiTurnOutcome({ ...ledger, boundary });
        // A stalled Windows shutdown needs a durable terminal from this prompt. Preserve a
        // failed or cancelled ledger for the usual classifier instead of assuming completion.
        if (!outcome || outcome.kind === 'unknown')
          throw Object.assign(new Error('Kimi ACP session close failed', { cause: error }), { code: 'KIMI_ACP_CLOSE' });
        timeout.throwIfAborted();
        if (child.exitCode === null && child.signalCode === null) retired = child.kill();
      }
      const [code, signal] = await exited;
      if (code !== 0 && !(retired && signal === 'SIGTERM'))
        throw Object.assign(new Error('Kimi ACP native process did not close cleanly'), { code: 'KIMI_ACP_EXIT' });
    }
    if (result?.stopReason === 'end_turn' && boundary && !outcome)
      outcome = await readKimiTurnOutcome({ ...ledger, boundary });
    const failure = outcome?.kind === 'failed' ? outcome.failure : undefined;
    await send({
      event: 'acp_frame',
      frame: {
        kind: 'terminal', stopReason: result?.stopReason, finalResponse: true,
        terminalLedger: outcome && {
          reason: outcome.kind, 'error.name': failure?.name, 'error.code': failure?.code,
          'error.message': failure?.message, 'error.details.statusCode': failure?.statusCode,
        },
      },
    });
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited.catch(() => undefined);
    child.stdout.destroy();
    await workspaceCarrier?.close();
  }
}
