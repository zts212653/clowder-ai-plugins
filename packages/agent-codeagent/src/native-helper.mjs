import { readFile, writeFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { resolveHelpCapabilities, resolveLoginState } from './capabilities.mjs';
import {
  applyProfileCaches,
  buildCliChildEnv,
  isUsableCliBinary,
  prepareChildLaunchEnv,
  prepareShadowHome,
  readLocalConfigSnapshot,
  readInstalledVersion,
  resolveCodeAgentCommand,
  resolveCommandFile,
  resolveConfigDir,
  resolveHostHome,
  restoreProfileCaches,
} from './config.mjs';
import { writeDetectDiagnostic } from './detect-diagnostics.mjs';
import { extractTranscriptTurnOutcome, locateTranscript, readCodeAgentHistory } from './history.mjs';
import {
  createServeClient,
  normalizeServeTool,
  startServeProcess,
  thinkingConfigFor,
} from './serve-client.mjs';

const send = (frame) => process.stdout.write(JSON.stringify(frame) + '\n');
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/;
// The Host aborts any detect action after 10s (agent-adapter-access.ts). Stay
// strictly below it so a persistently slow machine is classified with
// `serve_probe_timeout` instead of being killed by the Host deadline, while a
// normal or direct-exe start (0.6-2.75s) always finishes inside the budget.
const SERVE_PROBE_TIMEOUT_MS = 7_000;
const MIME_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};
const READ_ONLY_DENY = Object.freeze(['Bash', 'PowerShell', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit']);

function buildChildEnv(baseEnv, shadowHome, configDir) {
  const env = {
    ...baseEnv,
    HOME: shadowHome,
    USERPROFILE: shadowHome,
    CODEAGENT3_CONFIG_DIR: configDir,
  };
  delete env.AGENT_ADAPTER_INPUT_FILE;
  // Catalog/check/compact probes keep every cache in the shadow home; real turns restore them below.
  applyProfileCaches(env, shadowHome);
  return prepareChildLaunchEnv(env, configDir);
}

function parseModelSelection(requestedModel, providersList) {
  const raw = typeof requestedModel === 'string' ? requestedModel.trim() : '';
  if (!raw) return { model: '', provider: '' };
  const slash = raw.indexOf('/');
  const explicitProvider = slash > 0 ? raw.slice(0, slash) : '';
  const modelName = slash > 0 ? raw.slice(slash + 1) : raw;
  const list = Array.isArray(providersList) ? providersList : [];
  const exact = list.find(
    (item) =>
      item.id.toLowerCase() === modelName.toLowerCase() &&
      (!explicitProvider || item.providerId.toLowerCase() === explicitProvider.toLowerCase()),
  );
  if (exact) return { model: exact.id, provider: exact.providerId || explicitProvider };
  const byId = list.find((item) => item.id.toLowerCase() === raw.toLowerCase());
  if (byId) return { model: byId.id, provider: byId.providerId };
  return { model: modelName, provider: explicitProvider };
}

function messageTokens(info) {
  const t = info?.tokens;
  if (!t || typeof t !== 'object') return null;
  const n = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : 0);
  const input = n(t.input);
  const output = n(t.output);
  const reasoning = n(t.reasoning);
  const cacheRead = n(t.cache?.read);
  const cacheWrite = n(t.cache?.write);
  if (![input, output, reasoning, cacheRead, cacheWrite].some(Boolean)) return null;
  return { input, output, reasoning, cacheRead, cacheWrite };
}

function summarizeUsage(byMessage) {
  const sum = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
  for (const t of byMessage.values()) {
    for (const k of Object.keys(sum)) sum[k] += t[k] || 0;
  }
  if (![sum.input, sum.output, sum.reasoning, sum.cacheRead, sum.cacheWrite].some(Boolean)) return undefined;
  return {
    inputTokens: sum.input + sum.cacheRead,
    lastTurnInputTokens: sum.input + sum.cacheRead,
    outputTokens: sum.output,
    totalTokens: sum.input + sum.cacheRead + sum.output,
    ...(sum.cacheRead ? { cacheReadTokens: sum.cacheRead } : {}),
    ...(sum.cacheWrite ? { cacheCreationTokens: sum.cacheWrite } : {}),
  };
}

async function resolvePermission(input, sessionId, payload) {
  if (input.readOnly) return { reply: 'reject', message: 'Read-only mode blocks write/execution tools.' };
  const askUser =
    input.executionPreferences?.workspaceWriteApproval === 'ask_user' ||
    input.profileSettings?.executionApproval === 'ask_user';
  if (!askUser) return { reply: 'once' };
  if (!input.approvalBridgeFile) return { reply: 'reject', message: 'Approval bridge is unavailable.' };

  const { url, token } = JSON.parse(await readFile(input.approvalBridgeFile, 'utf8'));
  const callId = payload.tool?.callID || payload.id;
  const target = payload.metadata?.filepath || payload.metadata?.command || '';
  const toolName = target ? `${payload.permission} · ${target}` : String(payload.permission || 'Tool');
  const res = await fetch(url, {
    method: 'POST',
    signal: AbortSignal.timeout(120_000),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      token,
      conversationId: sessionId,
      callId,
      toolName,
      args: payload.metadata ?? {},
      cwd: input.workspace,
      choiceIds: ['allow_once', 'allow_always', 'reject_once'],
    }),
  });
  if (!res.ok) return { reply: 'reject', message: 'Approval bridge rejected the request.' };
  const decision = await res.json();
  const choice = decision.decisionId ?? (decision.approved ? 'allow_once' : 'reject_once');
  if (choice === 'allow_always') return { reply: 'always' };
  if (choice === 'allow_once') return { reply: 'once' };
  return { reply: 'reject', message: decision.reason || 'Permission denied by user.' };
}

/**
 * Serve detection: file metadata plus a cache-first capability read. A valid
 * fingerprint record answers with zero child processes; only a new or upgraded
 * binary pays one wide-budget `--help`. Login state is read from local files,
 * never from a blocking `auth status` (the turn reports a real expiry).
 */
async function runDetect(input) {
  const startedAt = performance.now();
  const carrier = 'serve';
  const hostHome = resolveHostHome(input);
  const configDir = resolveConfigDir(input);
  const { command, args } = resolveCodeAgentCommand(input);
  const resolved = resolveCommandFile(command);
  if (!resolved) {
    writeDetectDiagnostic(carrier, {
      status: 'not-installed',
      reason: 'codeagent_binary_not_found',
      probeMs: performance.now() - startedAt,
    });
    send({ status: 'not-installed', reason: 'codeagent_binary_not_found' });
    return;
  }
  const directExe = basename(resolved).toLowerCase() === 'codeagentcli.exe';
  if (!isUsableCliBinary(resolved)) {
    writeDetectDiagnostic(carrier, {
      status: 'unavailable',
      resolvedPath: resolved,
      directExe,
      reason: 'codeagent_binary_unusable',
      probeMs: performance.now() - startedAt,
    });
    send({ status: 'unavailable', reason: 'codeagent_binary_unusable' });
    return;
  }
  const metadata = readInstalledVersion(resolved, args);
  const caps = await resolveHelpCapabilities(resolved, args, {
    cwd: input.workspace,
    env: buildCliChildEnv(input),
    timeoutMs: SERVE_PROBE_TIMEOUT_MS,
  });
  const version = metadata.version || caps.version;
  const fields = {
    resolvedPath: resolved,
    directExe,
    cacheHit: caps.cacheHit,
    versionSource: metadata.version ? metadata.source : caps.version ? 'help' : '',
    probeMs: performance.now() - startedAt,
    timedOut: caps.timedOut,
  };
  if (caps.timedOut) {
    // Conservative: an unproven `serve` is never advertised, and the CLI
    // carrier is already ready without this probe.
    writeDetectDiagnostic(carrier, { ...fields, status: 'unavailable', reason: 'serve_probe_timeout' });
    send({ status: 'unavailable', reason: 'serve_probe_timeout' });
    return;
  }
  if (!caps.helpOk) {
    writeDetectDiagnostic(carrier, {
      ...fields,
      status: 'unavailable',
      reason: caps.reason || 'codeagent_cli_unreachable',
    });
    send({ status: 'unavailable', reason: 'codeagent_cli_unreachable' });
    return;
  }
  if (!caps.supportsServe) {
    writeDetectDiagnostic(carrier, { ...fields, status: 'unavailable', reason: 'codeagent_serve_unsupported' });
    send({ status: 'unavailable', reason: 'codeagent_serve_unsupported' });
    return;
  }
  const local = readLocalConfigSnapshot(configDir, hostHome, input.workspace);
  // File-only login evidence. A real token expiry is graded by the adapter from
  // the CLI's own output (codeagent_not_logged_in), never guessed here.
  const login = resolveLoginState(undefined, local);
  writeDetectDiagnostic(carrier, {
    ...fields,
    status: login === 'ready' ? 'ready' : 'login-required',
    loginSource: local.hasCredentials ? 'local' : 'none',
  });
  send({
    status: login === 'ready' ? 'ready' : 'login-required',
    ...(version ? { version } : {}),
    supportsNativeTool: true,
    ...(local.configuredModel ? { configuredModel: local.configuredModel } : {}),
    ...(local.configuredEffort ? { configuredEffort: local.configuredEffort } : {}),
    ...(local.customGateway ? { configurationMode: 'custom' } : {}),
  });
}

async function runCatalog(input) {
  const hostHome = resolveHostHome(input);
  const configDir = resolveConfigDir(input);
  const { command, args } = resolveCodeAgentCommand(input);
  const resolved = resolveCommandFile(command);
  const local = readLocalConfigSnapshot(configDir, hostHome, input.workspace);
  const shadowHome = prepareShadowHome({ hostHome, configDir, runHome: input.runHome, mcpServers: {} });
  const env = buildChildEnv(process.env, shadowHome, configDir);

  let models = [];
  let source = 'unavailable';
  if (resolved) {
    let server;
    try {
      server = await startServeProcess({
        command: resolved,
        baseArgs: args,
        configDir,
        cwd: input.workspace || input.runHome,
        env,
        readyTimeoutMs: 25_000,
      });
      const client = createServeClient({ port: server.port, token: server.token, cwd: input.workspace || input.runHome });
      const providers = await client.getProviders();
      if (providers.ok && providers.models.length > 0) {
        models = providers.models.map((m) => ({
          value: m.provider ? `${m.provider}/${m.id}` : m.id,
          label: m.providerLabel ? `${m.label} (${m.providerLabel})` : m.label,
        }));
        source = 'live';
      }
    } catch {
      // Fall back to local cache
    } finally {
      await server?.stop().catch(() => {});
    }
  }

  if (!models.length && local.cachedModels.length) {
    models = local.cachedModels;
    source = 'configured';
  }
  if (local.configuredModel && !models.some((m) => m.value === local.configuredModel || m.value.endsWith(`/${local.configuredModel}`))) {
    models.unshift({ value: local.configuredModel, label: local.configuredModel });
    if (source === 'unavailable') source = 'configured';
  }

  send({
    status: source,
    models,
    ...(local.configuredModel
      ? {
          defaultModel: local.configuredModel,
          defaultModelLabel: local.configuredModel,
          defaultModelSource: 'tool_config',
        }
      : {}),
  });
}

async function runCheck(input) {
  const hostHome = resolveHostHome(input);
  const configDir = resolveConfigDir(input);
  const { command, args } = resolveCodeAgentCommand(input);
  const resolved = resolveCommandFile(command);
  if (!resolved) {
    send({ event: 'failure', code: 'codeagent_unavailable', reason: 'CodeAgent executable not found' });
    return;
  }
  const expected = input.nativeSessionId;
  if (!expected) {
    send({ event: 'ready' });
    return;
  }
  if (!SESSION_ID_RE.test(expected)) {
    send({ event: 'failure', code: 'resume_unavailable', reason: 'Invalid CodeAgent session ID' });
    return;
  }
  const transcript = await locateTranscript(configDir, input.workspace, expected);
  if (transcript) {
    send({ event: 'binding', nativeSessionId: expected });
    return;
  }
  const shadowHome = prepareShadowHome({ hostHome, configDir, runHome: input.runHome, mcpServers: {} });
  const env = buildChildEnv(process.env, shadowHome, configDir);
  let server;
  try {
    server = await startServeProcess({
      command: resolved,
      baseArgs: args,
      configDir,
      cwd: input.workspace,
      env,
      readyTimeoutMs: 25_000,
    });
    const client = createServeClient({ port: server.port, token: server.token, cwd: input.workspace });
    const session = await client.getSession(expected);
    if (!session?.id || session.id !== expected) {
      send({ event: 'failure', code: 'resume_unavailable', reason: 'CodeAgent session not found' });
      return;
    }
    send({ event: 'binding', nativeSessionId: expected });
  } finally {
    await server?.stop().catch(() => {});
  }
}

async function runCompact(input) {
  const hostHome = resolveHostHome(input);
  const configDir = resolveConfigDir(input);
  const { command, args } = resolveCodeAgentCommand(input);
  const resolved = resolveCommandFile(command);
  if (!resolved || !input.nativeSessionId) {
    throw new Error('CodeAgent compact session is unavailable');
  }
  const shadowHome = prepareShadowHome({ hostHome, configDir, runHome: input.runHome, mcpServers: {} });
  const env = buildChildEnv(process.env, shadowHome, configDir);
  let server;
  try {
    server = await startServeProcess({
      command: resolved,
      baseArgs: args,
      configDir,
      cwd: input.workspace,
      env,
      readyTimeoutMs: 25_000,
    });
    const client = createServeClient({ port: server.port, token: server.token, cwd: input.workspace });
    const session = await client.getSession(input.nativeSessionId);
    if (!session?.id) throw new Error('CodeAgent session unavailable for compaction');
    const providers = await client.getProviders();
    let { model, provider } = parseModelSelection(input.model, providers.models);
    if (!model || !provider) {
      model = model || session.model?.id || providers.models?.[0]?.id || '';
      provider = provider || session.model?.providerID || providers.models?.[0]?.providerId || '';
    }
    if (!model || !provider) throw new Error('CodeAgent model/provider unavailable for compaction');
    const res = await client.summarize(input.nativeSessionId, { providerID: provider, modelID: model });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`CodeAgent compact failed: HTTP ${res.status} ${res.text.slice(0, 120)}`);
    }
    const marker = String(res.json?.messageID || res.json?.id || `compact-${Date.now()}`);
    send({ event: 'compaction', marker });
    send({ event: 'compacted' });
  } finally {
    await server?.stop().catch(() => {});
  }
}

async function runTurn(input) {
  const hostHome = resolveHostHome(input);
  const configDir = resolveConfigDir(input);
  const { command, args } = resolveCodeAgentCommand(input);
  const resolved = resolveCommandFile(command);
  if (!resolved) {
    send({ event: 'failure', code: 'codeagent_unavailable', message: 'CodeAgent executable not found' });
    return;
  }

  const mcpServers = input.readOnly ? {} : (input.mcpConfiguration?.mcpServers ?? {});
  const shadowHome = prepareShadowHome({ hostHome, configDir, runHome: input.runHome, mcpServers });
  const env = buildChildEnv(process.env, shadowHome, configDir);
  // Keep the filtered MCP state in the shadow HOME. Only real turns restore the operator's extension caches.
  restoreProfileCaches(env, input, hostHome);

  let settingsFile = '';
  if (input.readOnly) {
    settingsFile = join(input.runHome, 'readonly-settings.json');
    await writeFile(settingsFile, JSON.stringify({ permissions: { deny: READ_ONLY_DENY } }), {
      encoding: 'utf8',
      mode: 0o600,
    });
  }

  let server;
  let sse;
  const stdinLines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  try {
    server = await startServeProcess({
      command: resolved,
      baseArgs: args,
      configDir,
      cwd: input.workspace,
      env,
      settingsFile,
      readyTimeoutMs: 30_000,
    });
    const client = createServeClient({ port: server.port, token: server.token, cwd: input.workspace });
    const providers = await client.getProviders();
    let { model, provider } = parseModelSelection(input.model, providers.models);

    const exact = input.nativeSessionId;
    let sessionId = exact;
    const knownMessages = new Set();
    if (exact) {
      const existing = await client.getSession(exact);
      if (!existing?.id || existing.id !== exact) {
        send({ event: 'failure', code: 'resume_unavailable', message: 'CodeAgent session unavailable' });
        return;
      }
      for (const msgId of await client.listMessages(exact)) knownMessages.add(msgId);
      if (!model && existing.model?.id) {
        model = existing.model.id;
        provider = provider || existing.model.providerID || '';
      }
    } else {
      const created = await client.createSession({
        title: input.role ? String(input.role).slice(0, 80) : undefined,
        permissionMode: input.readOnly ? 'plan' : 'bypassPermissions',
        model: model && provider ? model : undefined,
        provider: model && provider ? provider : undefined,
      });
      sessionId = created.id;
      if (!SESSION_ID_RE.test(sessionId)) {
        throw new Error('CodeAgent returned an invalid session ID');
      }
    }

    const instructions = !exact ? String(input.instructions || '').trim() : '';
    const appendInstructions = String(input.systemPrompt || '').trim() || undefined;
    const combinedSystem = [instructions, appendInstructions].filter(Boolean).join('\n\n') || undefined;

    send({
      event: 'codeagent_bound',
      nativeSessionId: sessionId,
      nativeInstructions: instructions,
      ...(appendInstructions ? { appendInstructions } : {}),
      declaredServerNames: Object.keys(mcpServers).sort(),
    });

    const promptPromise = Promise.withResolvers();
    let cancelRequested = false;
    const pumpStdin = (async () => {
      try {
        for await (const line of stdinLines) {
          if (!line.trim()) continue;
          const frame = JSON.parse(line);
          if (typeof frame.prompt === 'string') {
            if (frame.prompt !== input.prompt) throw new Error('CodeAgent frozen input mismatch');
            promptPromise.resolve(frame.prompt);
            continue;
          }
          if (frame.method === 'cancel') {
            cancelRequested = true;
            await client.abort(sessionId).catch(() => {});
          }
        }
        promptPromise.reject(new Error('CodeAgent frozen input closed'));
      } catch (error) {
        promptPromise.reject(error);
      }
    })();
    void pumpStdin.catch(() => {});

    const promptText = await promptPromise.promise;
    const images = await Promise.all(
      (input.messageImagePaths ?? []).map(async (path, index) => ({
        type: 'file',
        mime: MIME_TYPES[extname(path).toLowerCase()] || 'image/png',
        filename: `image-${index}`,
        url: `data:${MIME_TYPES[extname(path).toLowerCase()] || 'image/png'};base64,${await readFile(path, 'base64')}`,
      })),
    );
    const parts = [{ type: 'text', text: promptText }, ...images];

    const turnDone = Promise.withResolvers();
    let settled = false;
    let sawBusy = false;
    let cancelled = cancelRequested;
    let errorMessage = '';
    const sentParts = new Map();
    const tokenUsage = new Map();
    const toolsStarted = new Set();
    const toolsFinished = new Set();

    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      turnDone.resolve(outcome);
    };

    const transcriptFile = await locateTranscript(configDir, input.workspace, sessionId);
    const baseOffset = 0;

    const handleSseEvent = (event) => {
      if (settled || !event || typeof event !== 'object') return;
      const p = event.properties || {};
      if (p.sessionID && p.sessionID !== sessionId) return;
      if (p.backgroundQuery === true) return;
      const msgId = p.messageID || p.part?.messageID || p.info?.id;
      if (msgId && knownMessages.has(msgId)) return;

      switch (event.type) {
        case 'session.status':
          if (p.status?.type === 'busy') sawBusy = true;
          else if (p.status?.type === 'idle' && sawBusy) {
            finish({ stopReason: cancelled ? 'cancelled' : errorMessage ? 'error' : 'end_turn', finalResponse: !errorMessage && !cancelled });
          }
          break;
        case 'session.idle':
          if (sawBusy) {
            finish({ stopReason: cancelled ? 'cancelled' : errorMessage ? 'error' : 'end_turn', finalResponse: !errorMessage && !cancelled });
          }
          break;
        case 'session.error':
          sawBusy = true;
          if (p.error?.name === 'MessageAbortedError' || p.result === 'aborted') {
            cancelled = true;
            finish({ stopReason: 'cancelled', finalResponse: false });
          } else {
            errorMessage = p.error?.message || p.error?.name || 'CodeAgent execution failed';
            finish({ stopReason: 'error', finalResponse: false, error: errorMessage });
          }
          break;
        case 'message.updated': {
          const info = p.info;
          if (info?.role === 'assistant' && info.id) {
            const tokens = messageTokens(info);
            if (tokens) {
              const prior = tokenUsage.get(info.id);
              tokenUsage.set(
                info.id,
                prior
                  ? Object.fromEntries(Object.entries(tokens).map(([k, v]) => [k, Math.max(v, prior[k])]))
                  : tokens,
              );
            }
          }
          break;
        }
        case 'message.part.delta': {
          sawBusy = true;
          if (!p.delta || (p.field !== 'text' && p.field !== 'thinking')) return;
          const partKey = `${p.messageID || 'msg'}:${p.partID || '0'}:${p.field}`;
          sentParts.set(partKey, (sentParts.get(partKey) || '') + p.delta);
          send({
            event: p.field === 'thinking' ? 'thinking' : 'output',
            text: p.delta,
          });
          break;
        }
        case 'message.part.updated': {
          sawBusy = true;
          const part = p.part;
          if (!part) return;
          if (part.type === 'text' || part.type === 'reasoning') {
            const field = part.type === 'text' ? 'text' : 'thinking';
            const partKey = `${part.messageID || 'msg'}:${part.id || '0'}:${field}`;
            const seen = sentParts.get(partKey) || '';
            const full = String(part.text || '');
            if (full.length > seen.length && full.startsWith(seen)) {
              const delta = full.slice(seen.length);
              sentParts.set(partKey, full);
              send({ event: field === 'thinking' ? 'thinking' : 'output', text: delta });
            }
            return;
          }
          if (part.type === 'tool' && part.callID) {
            const norm = normalizeServeTool(part);
            if (!toolsStarted.has(part.callID)) {
              toolsStarted.add(part.callID);
              send({
                event: 'tool_call',
                callId: part.callID,
                name: norm.name,
                input: norm.input,
              });
            }
            const status = part.state?.status;
            if ((status === 'completed' || status === 'error') && !toolsFinished.has(part.callID)) {
              toolsFinished.add(part.callID);
              const out = status === 'completed' ? part.state?.output : part.state?.error;
              send({
                event: 'tool_result',
                callId: part.callID,
                status: status === 'completed' ? 'ok' : 'error',
                ...(out != null && String(out) ? { output: String(out).slice(0, 8192) } : {}),
              });
            }
          }
          break;
        }
        case 'permission.asked':
          void resolvePermission(input, sessionId, p)
            .then(({ reply, message }) => client.replyPermission(p.id, reply, message))
            .catch(() => client.replyPermission(p.id, 'reject', 'Permission resolution failed').catch(() => {}));
          break;
        case 'question.asked':
          void client.rejectQuestion(p.id).catch(() => {});
          break;
        default:
          break;
      }
    };

    sse = await client.subscribeEvents({
      onEvent: handleSseEvent,
      onDisconnect: () => {
        if (settled) return;
        // Attempt transcript recovery if SSE dropped mid-turn
        void (async () => {
          const file = transcriptFile || (await locateTranscript(configDir, input.workspace, sessionId));
          for (let attempt = 0; attempt < 10 && !settled; attempt++) {
            const recovered = await extractTranscriptTurnOutcome(file, { baseOffset });
            if (recovered?.status === 'completed') {
              if (recovered.text && !sentParts.size) {
                send({ event: 'output', text: recovered.text });
              }
              finish({ stopReason: recovered.stopReason || 'end_turn', finalResponse: true });
              return;
            }
            if (recovered?.status === 'interrupted') {
              cancelled = true;
              finish({ stopReason: 'cancelled', finalResponse: false });
              return;
            }
            if (recovered?.status === 'failed') {
              finish({ stopReason: 'error', finalResponse: false, error: recovered.error });
              return;
            }
            await new Promise((r) => setTimeout(r, 300));
          }
          finish({ stopReason: cancelled ? 'cancelled' : 'error', finalResponse: false, error: 'CodeAgent SSE disconnected' });
        })();
      },
    });

    const effort = input.reasoningEffortOverride ?? input.executionPreferences?.effort;
    const thinking = thinkingConfigFor(effort);
    const makePromptBody = (withThinking) => ({
      parts,
      permission_mode: input.readOnly ? 'plan' : 'bypassPermissions',
      ...(combinedSystem ? { append_system_prompt: combinedSystem } : {}),
      ...(withThinking ? { thinking_config: withThinking } : {}),
      ...(model && provider ? { model: { providerID: provider, modelID: model } } : {}),
    });

    let postRes = await client.promptAsync(sessionId, makePromptBody(thinking));
    if (thinking && [400, 422].includes(postRes.status)) {
      postRes = await client.promptAsync(sessionId, makePromptBody(null));
    }
    if (postRes.status < 200 || postRes.status >= 300) {
      throw new Error(`CodeAgent prompt_async failed: HTTP ${postRes.status} ${postRes.text.slice(0, 160)}`);
    }

    const terminal = await turnDone.promise;
    const usage = summarizeUsage(tokenUsage);
    send({
      event: 'terminal',
      ...terminal,
      ...(usage ? { usage } : {}),
    });
  } finally {
    stdinLines.close();
    process.stdin.pause();
    sse?.close();
    await server?.stop().catch(() => {});
  }
}

const mode = process.argv[2];
const launch = JSON.parse(await readFile(process.env.AGENT_ADAPTER_INPUT_FILE, 'utf8'));
if (mode === 'history') {
  try {
    send(await readCodeAgentHistory(launch));
  } catch (error) {
    process.stderr.write(`${error?.message ?? error}\n`);
    process.exitCode = 1;
  }
} else if (mode === 'detect') {
  await runDetect(launch).catch((error) => {
    send({ status: 'unavailable', reason: error?.message ?? 'codeagent_detect_failed' });
  });
} else if (mode === 'catalog') {
  await runCatalog(launch).catch(() => {
    send({ status: 'unavailable', models: [], message: 'codeagent_catalog_failed' });
  });
} else if (mode === 'check') {
  await runCheck(launch).catch((error) => {
    send({ event: 'failure', code: 'resume_unavailable', reason: error?.message ?? 'codeagent_check_failed' });
  });
} else if (mode === 'compact') {
  await runCompact(launch).catch((error) => {
    send({ event: 'failure', code: 'compact_failed', reason: error?.message ?? 'codeagent_compact_failed' });
  });
} else if (mode === 'turn') {
  await runTurn(launch).catch((error) => {
    send({ event: 'failure', code: 'codeagent_serve_failed', message: error?.message ?? 'codeagent_serve_failed' });
    process.exitCode = 1;
  });
} else {
  process.stderr.write(`Unknown CodeAgent helper mode: ${mode}\n`);
  process.exitCode = 1;
}
