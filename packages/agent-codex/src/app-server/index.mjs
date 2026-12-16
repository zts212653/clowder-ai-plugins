import { createTurnEvidence } from './turn-evidence.mjs';
import { codexNativeOptions, detectCodexNative } from '../native-configuration.mjs';
import { appServerTurnUsage, prepareWatcherPlan, watcherHistoryCall, watcherToolHandler } from './watcher-session.mjs';
import { matchesLiveMcpInventory, runLiveSession } from './live-session.mjs';
import { detectAppServer } from './detect.mjs';
import { stageGatewayProfile } from './gateway-profile.mjs';
import { createHash } from 'node:crypto';
import { win32 } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AppServerConnectionClosed, createAppServerRpc, isActiveWriterRejection, isMissingSavedThread } from './app-server-rpc.mjs';
import { parseMcpPolicy, matchesMcpConfiguration, matchesMcpInventory, projectNativeMcp } from './mcp-inventory.mjs';
import { projectCodexSubexecution } from './subexecution-identity.mjs';
import { createCodexSubexecutionTracker } from './subexecution-tracker.mjs';
import { nativeGoal, projectNativeGoal } from './native-goal.mjs';
import { nativeCompaction } from './native-compaction.mjs';
import { nativeCapabilitySource } from './capability-source.mjs';
import { nativeFork, nativeStatus } from './native-status.mjs';
import { nativeReview } from './native-review.mjs';
import { capacityDelays, createCapacityCheckpoint, isCapacityFailure } from './capacity-checkpoint.mjs';
import { createCodexCapabilityConsent } from './capability-consent.mjs';
import { runtimeElicitation } from './runtime-elicitation.mjs';
import { generatedImageObservation } from './generated-image.mjs';
import { projectControlProcess } from './control-process.mjs';
import { createNativeOutputProjector } from '../native-output.mjs';
import { createNativeSignatureFinalizer } from '../native-signature.mjs';
import { createAsyncQuestionProjector } from '../native-question.mjs';
import { createNativePlanProjector, projectNativeReasoning, projectNativeReconnect, projectNativeTaskList } from '../native-progress.mjs';
import { nativeMcpGallery, toolOutputFacts } from '../native-tool-output.mjs';

const STOP_GRACE_MS = 5_000;
const ACTIVE_WRITER_WAIT_MS = 60_000;
const ACTIVE_WRITER_MAX_DELAY_MS = 5_000;
const ACTIVE_WRITER_FIRST_DELAY_MS = 250;
const nativeId = (value) => typeof value === 'string' && /^[^\s\x00-\x1f]{1,512}$/.test(value);
const failed = { type: 'done', outcome: 'failed', errorCode: 'codex_app_server_unavailable' };
const sandboxModes = ['read-only', 'workspace-write', 'danger-full-access'];
const approvalPolicies = ['untrusted', 'on-failure', 'on-request', 'never'];

function requestStop(session, turn) {
  turn.cancelRequested = true;
  turn.capacityWait?.abort();
  turn.stopTimer ??= setTimeout(() => void session.rpc.close(true).catch(() => undefined), STOP_GRACE_MS);
  turn.stopTimer.unref?.();
  if (!turn.id) return;
  turn.interrupt ??= session.rpc.request('turn/interrupt', { threadId: session.nativeId, turnId: turn.id });
  return turn.interrupt;
}

const oauthProviders = ['openai', 'openai_https'];
const savedOAuthId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu;
const oauthConfigKeys = ['model_provider', 'forced_login_method', 'cli_auth_credentials_store', 'forced_chatgpt_workspace_id', 'sqlite_home'];
const resumeUnavailable = { ok: false, code: 'resume_unavailable', reason: 'Codex native thread unavailable' };
const oauthUnavailable = 'Codex App Server OAuth authorization is unavailable';

function compatibleAppServer(userAgent) {
  const version = /^clowder-ai\/(\d+)\.(\d+)\.\d+ /u.exec(userAgent ?? '');
  return version !== null && (Number(version[1]) > 0 || Number(version[2]) >= 173);
}

async function verifyOAuthAccount(rpc, config, signal, authorizeAccount) {
  if (!authorizeAccount) {
    if (!oauthProviders.includes(config.model_provider) || config.forced_login_method !== 'chatgpt' ||
      config.cli_auth_credentials_store !== 'file' || typeof config.forced_chatgpt_workspace_id !== 'string' ||
      !config.forced_chatgpt_workspace_id.trim()) return false;
    const reply = await rpc.request('configRequirements/read', {});
    signal.throwIfAborted();
    if (!reply || !Object.hasOwn(reply, 'requirements')) return false;
    const required = reply.requirements;
    if (required !== null && (!required || typeof required !== 'object' || Array.isArray(required) ||
      oauthConfigKeys.some((key) => required[key] != null && required[key] !== config[key]) ||
      (required.allowed_login_methods != null &&
        (!Array.isArray(required.allowed_login_methods) || !required.allowed_login_methods.includes('chatgpt'))))) return false;
  }

  const observed = await rpc.request('account/read', { refreshToken: false });
  signal.throwIfAborted();
  if (observed?.account?.type !== 'chatgpt') return false;
  if (!authorizeAccount) return true;
  const user = observed.userId?.trim() || observed.account.email?.trim().toLowerCase();
  const workspace = observed.workspaceRouting?.chatgptAccountId;
  if (!nativeId(user) || !nativeId(workspace))
    return false;
  const proof = createHash('sha256').update(JSON.stringify([user, workspace])).digest('hex');
  return (await authorizeAccount(proof, signal)) === true;
}

function matchesOAuthThread(thread, cwd, provider) {
  if (typeof cwd !== 'string' || !cwd || typeof thread?.cwd !== 'string' || !thread.cwd ||
    (thread.modelProvider !== undefined && thread.modelProvider !== provider)) return false;
  if (thread.cwd === cwd) return true;
  return win32.parse(cwd).root.length > 1 && win32.parse(thread.cwd).root.length > 1 &&
    win32.normalize(cwd).toLowerCase() === win32.normalize(thread.cwd).toLowerCase();
}

function create() {
  const controls = Object.fromEntries(
    Object.entries({
      goal: nativeGoal,
      compact: nativeCompaction,
      capabilitySource: nativeCapabilitySource,
      status: nativeStatus,
      fork: nativeFork,
      review: nativeReview,
    }).map(([name, action]) => [
      name,
      (input, context) => action(input, projectControlProcess(context, name === 'fork')),
    ]),
  );
  return {
    start() {
      const sessions = new Map();
      const openingSessions = new Set();
      return {
        actions: {
          ...controls,
          describe: () => ({
            title: 'Codex App Server',
            applies: { prompt: 'live', tools: 'restart', model: 'live', options: 'live' },
            input: { steer: true, readReceipt: true, inspect: true },
          }),
          async detect(input, context) {
            const state = input.planId ? await detectAppServer(input, context) : undefined;
            return (await detectCodexNative(context, true, state)) ?? (await detectAppServer(input, context));
          },
          options: (input, context) => codexNativeOptions(input, context, true),
          async openSession(input, context) {
            const runtime = context?.nativeRuntime;
            if (!runtime?.openProcess)
              return { ok: false, code: 'failed', reason: 'Codex App Server launch port is unavailable' };
            if (sessions.has(input.sessionId) || openingSessions.has(input.sessionId))
              return { ok: false, code: 'session_busy', reason: 'Codex App Server session ID is already open' };
            const nativeMcp = input.nativeMcp === undefined ? undefined : projectNativeMcp(input.nativeMcp);
            const mcpPolicy = input.mcpPolicy === undefined
              ? undefined
              : parseMcpPolicy(Array.isArray(input.mcpPolicy) ? [...input.mcpPolicy, ...(nativeMcp?.inventory ?? [])] : null);
            if (mcpPolicy === null || (input.nativeMcp !== undefined && !nativeMcp))
              return { ok: false, code: 'failed', reason: 'Codex App Server MCP policy is invalid' };
            const nativePolicy = input.nativePolicy;
            const authorizeAccount = runtime.authorizeAccount;
            const watcher = runtime.watcher;
            const liveMcpServers = input.liveMcpServers;
            const planMode = input.planMode === true && Boolean(authorizeAccount) && !watcher && liveMcpServers === undefined;
            if (liveMcpServers !== undefined && (
              watcher || mcpPolicy !== undefined || !authorizeAccount ||
              nativePolicy?.sandbox !== 'read-only' || nativePolicy.approvalPolicy !== 'never' ||
              !Array.isArray(liveMcpServers) || liveMcpServers.length > 16 ||
              liveMcpServers.some(name => typeof name !== 'string' || !/^[a-z0-9-]{1,64}$/u.test(name)) ||
              new Set(liveMcpServers).size !== liveMcpServers.length
            )) return { ok: false, code: 'failed', reason: 'Codex Live launch policy unavailable' };
            if (watcher && (!authorizeAccount || typeof watcher.prepare !== 'function' || mcpPolicy?.size > 0 ||
                (nativePolicy && (nativePolicy.sandbox !== 'read-only' || nativePolicy.approvalPolicy !== 'never'))))
              return { ok: false, code: 'failed', reason: 'Codex watcher launch policy unavailable' };
            if ((authorizeAccount && !watcher && liveMcpServers === undefined && (!nativePolicy || mcpPolicy === undefined)) ||
              (!authorizeAccount && [...(mcpPolicy?.values() ?? [])].some(server => server.digest)))
              return { ok: false, code: 'failed', reason: 'Codex App Server native authority is unavailable' };
            if (nativePolicy !== undefined &&
              (!sandboxModes.includes(nativePolicy?.sandbox) || !approvalPolicies.includes(nativePolicy?.approvalPolicy)))
              return { ok: false, code: 'failed', reason: 'Codex App Server native tool policy is invalid' };
            const expected = input.resume?.nativeSessionId;
            const roleInstructions = expected && input.instructions?.trim() ? input.instructions : undefined;
            async function open(replace = false) {
              let rpc;
              let checkingSavedThread = false;
              let waitingForWriter = false;
              let replaceOnClose = false;
              let failureReason = 'Codex App Server launch plan could not start';
              try {
                context.signal.throwIfAborted();
                if (input.gatewayProfile && !replace) await stageGatewayProfile(input.gatewayProfile, context);
                const process = replace
                  ? await runtime.replaceProcess(context.signal)
                  : await runtime.openProcess({
                    hostSessionId: input.sessionId,
                    ...(input.processPlanId ? { planId: input.processPlanId } : { args: ['app-server'] }),
                  }, context.signal);
                failureReason = 'Codex App Server initialize handshake failed';
                rpc = createAppServerRpc(process);
                const initialized = await rpc.request('initialize', {
                  clientInfo: { name: 'clowder-ai', title: 'Clowder AI', version: '1' },
                  capabilities: watcher || liveMcpServers !== undefined || roleInstructions || planMode ? { experimentalApi: true } : {},
                }, context.signal);
                const compatible = compatibleAppServer(initialized?.userAgent);
                if (!compatible && (roleInstructions || planMode)) {
                  await rpc.close().catch(() => undefined);
                  return { ok: false, code: 'failed', reason: planMode
                    ? 'Codex planning mode requires App Server 0.173.0 or newer'
                    : 'Codex role-aware resume requires App Server 0.173.0 or newer' };
                }
                await rpc.notify('initialized');
                failureReason = 'Codex App Server configuration verification failed';
                // An ordinary CLI profile may carry secrets in its tool config. Host-owned
                // launch policy and explicit inventory expectations replace a config dump.
                const inspected = authorizeAccount ? undefined :
                  await rpc.request('config/read', { cwd: input.cwd, includeLayers: false }, context.signal).catch(() => undefined);
                context.signal.throwIfAborted();
                const config = inspected?.config;
                const oauth = Boolean(authorizeAccount) || oauthProviders.includes(config?.model_provider) || config?.forced_login_method === 'chatgpt';
                let watcherPlan;
                let modelProvider = authorizeAccount ? 'openai' : config?.model_provider;
                if (nativePolicy && !authorizeAccount && (!oauth || config?.sandbox_mode !== nativePolicy.sandbox ||
                  config?.approval_policy !== nativePolicy.approvalPolicy)) {
                  await rpc.close().catch(() => undefined);
                  return { ok: false, code: 'failed', reason: 'Codex App Server could not verify the authorized native tool policy' };
                }
                if (!authorizeAccount && (!matchesMcpConfiguration(config?.mcp_servers, mcpPolicy) || (mcpPolicy && !oauth))) {
                  await rpc.close().catch(() => undefined);
                  return {
                    ok: false,
                    code: 'failed',
                    reason: mcpPolicy ? 'Codex App Server could not verify the authorized MCP configuration'
                      : config?.mcp_servers !== null && typeof config?.mcp_servers === 'object' && !Array.isArray(config.mcp_servers)
                        ? 'Codex App Server MCP configuration is not empty'
                        : 'Codex App Server could not verify an empty MCP configuration',
                  };
                }
                if (oauth) {
                  failureReason = oauthUnavailable;
                  replaceOnClose = Boolean(expected && authorizeAccount && !watcher && liveMcpServers === undefined);
                  if (!compatible ||
                    !(await verifyOAuthAccount(rpc, config, context.signal, authorizeAccount))) throw new Error(oauthUnavailable);
                  replaceOnClose = false;
                  if (watcher) {
                    failureReason = 'Codex watcher configuration unavailable';
                    watcherPlan = await prepareWatcherPlan(watcher);
                    modelProvider = watcherPlan.config.model_provider;
                    context.signal.throwIfAborted();
                  }
                  failureReason = 'Codex App Server could not verify the OAuth thread';
                  if (expected) {
                    if (!savedOAuthId.test(expected)) throw new Error(failureReason);
                    checkingSavedThread = true;
                    const lookup = await rpc.request('thread/read', { threadId: expected, includeTurns: false });
                    context.signal.throwIfAborted();
                    if (lookup?.thread?.id !== expected || !matchesOAuthThread(lookup.thread, input.cwd, modelProvider))
                      throw new Error(failureReason);
                  }
                }
                failureReason = expected ? 'Codex App Server thread resume failed' : 'Codex App Server thread start failed';
                checkingSavedThread = Boolean(expected);
                replaceOnClose = Boolean(expected && !oauth);
                const threadParams = {
                  ...(expected ? { threadId: expected, excludeTurns: true } : {}),
                  ...(input.cwd ? { cwd: input.cwd } : {}),
                  ...(watcherPlan ? {
                    baseInstructions: watcherPlan.instructions, developerInstructions: '', config: watcherPlan.config,
                    ...(input.model ? { model: input.model } : {}),
                    ...(!expected ? { dynamicTools: watcherPlan.tools.map(t => ({ type: 'function', name: t.name,
                      description: t.description ?? '', inputSchema: t.inputSchema })) } : {}),
                  } : input.instructions ? { developerInstructions: input.instructions } : {}),
                  sandbox: nativePolicy?.sandbox ?? 'read-only',
                  approvalPolicy: nativePolicy?.approvalPolicy ?? 'never',
                  ...(nativePolicy ? { approvalsReviewer: 'auto_review' } : {}),
                };
                let result;
                let resumeSignal = context.signal;
                let retryDelay = ACTIVE_WRITER_FIRST_DELAY_MS;
                for (;;) {
                  try {
                    result = await rpc.request(expected ? 'thread/resume' : 'thread/start', threadParams, resumeSignal);
                    break;
                  } catch (error) {
                    if (input.waitForActiveWriter !== true || watcher || liveMcpServers !== undefined ||
                        !isActiveWriterRejection(error, expected)) throw error;
                    if (!waitingForWriter) {
                      waitingForWriter = true;
                      resumeSignal = AbortSignal.any([context.signal, AbortSignal.timeout(ACTIVE_WRITER_WAIT_MS)]);
                    }
                    await delay(retryDelay, undefined, { signal: resumeSignal });
                    retryDelay = Math.min(retryDelay * 2, ACTIVE_WRITER_MAX_DELAY_MS);
                  }
                }
                const id = result?.thread?.id;
                context.signal.throwIfAborted();
                if (oauth) failureReason = 'Codex App Server could not verify the OAuth thread';
                if (oauth && (!savedOAuthId.test(id ?? '') || (expected && id !== expected) ||
                  !matchesOAuthThread(result?.thread, input.cwd, modelProvider))) throw new Error(failureReason);
                if (!nativeId(id) || (expected && id !== expected)) {
                  await rpc.close().catch(() => undefined);
                  return expected && !waitingForWriter && !replace ? resumeUnavailable
                    : { ok: false, code: 'failed', reason: failureReason };
                }
                sessions.set(input.sessionId, {
                  rpc, nativeId: id, model: input.model, effort: input.effort, mcpPolicy, nativePolicy,
                  watcher: watcherPlan, liveMcpServers, inputDisabled: input.inputDisabled === true,
                  resumedRole: !watcher && (roleInstructions || planMode) && {
                    mode: planMode ? 'plan' : 'default',
                    instructions: planMode ? input.instructions : roleInstructions,
                    model: result.model, effort: result.reasoningEffort,
                  },
                });
                return { ok: true, binding: { state: 'bound', nativeSessionId: id } };
              } catch (error) {
                await rpc?.close().catch(() => undefined);
                if (waitingForWriter || isActiveWriterRejection(error, expected))
                  return { ok: false, code: 'failed', reason: 'Codex native thread resume stopped after writer contention' };
                if (replaceOnClose && !replace && runtime.replaceProcess && !context.signal.aborted &&
                    error instanceof AppServerConnectionClosed) return open(true);
                if (!context.signal.aborted && !replace && checkingSavedThread && isMissingSavedThread(error, expected)) return resumeUnavailable;
                return { ok: false, code: 'failed', reason: failureReason };
              }
            }
            openingSessions.add(input.sessionId);
            return open().finally(() => openingSessions.delete(input.sessionId));
          },
          inspectSessionContinuity({ sessionId, requestedRuntimeSessionId }) {
            const session = sessions.get(sessionId);
            if (!session) return { evidence: { kind: 'unavailable', reason: 'binding_mismatch' } };
            const runtimeSessionId = session.nativeId;
            return { evidence: requestedRuntimeSessionId === undefined
              ? { kind: 'started', runtimeSessionId }
              : { kind: runtimeSessionId === requestedRuntimeSessionId ? 'resumed' : 'mismatched',
                requestedRuntimeSessionId, runtimeSessionId } };
          },
          async *startTurn(input, context) {
            const session = sessions.get(input.sessionId);
            if (!session || session.turn) {
              yield failed;
              return;
            }
            const live = context.nativeRuntime?.live;
            if (Boolean(live) !== Boolean(session.liveMcpServers)) {
              yield failed;
              return;
            }
            if (live) {
              const turn = { invocationId: input.invocationId, live: true };
              session.turn = turn;
              try {
                const inventory = await session.rpc.request('mcpServerStatus/list', {
                  threadId: session.nativeId, detail: 'toolsAndAuthOnly', limit: 100,
                }).catch(() => undefined);
                context.signal.throwIfAborted();
                if (!matchesLiveMcpInventory(inventory, session.liveMcpServers)) {
                  yield { type: 'done', outcome: 'failed', errorCode: 'codex_mcp_inventory_mismatch' };
                  return;
                }
                const model = input.model ?? session.model ?? session.resumedRole?.model;
                const effort = input.effort ?? session.effort ?? session.resumedRole?.effort;
                const role = session.resumedRole;
                if (role && !model) throw new Error('Codex resumed Live thread did not provide an effective model');
                yield* runLiveSession({
                  rpc: session.rpc, live, signal: context.signal,
                  invocationId: input.invocationId,
                  scope: { hostSessionId: input.sessionId, nativeSessionId: session.nativeId },
                  initialTurn: {
                    threadId: session.nativeId, input: [{ type: 'text', text: input.prompt, text_elements: [] }],
                    ...(role ? { collaborationMode: { mode: 'default', settings: {
                      model, reasoning_effort: effort || null, developer_instructions: role.instructions,
                    } } } : { ...(model ? { model } : {}), ...(effort ? { effort } : {}) }),
                  },
                });
              } catch {
                if (context.signal.aborted || turn.cancelRequested) yield { type: 'done', outcome: 'cancelled' };
                else yield failed;
              } finally {
                await session.rpc.close(Boolean(turn.cancelRequested)).catch(() => undefined);
                session.turn = undefined;
              }
              return;
            }
            const watcher = session.watcher;
            const watcherPort = context.nativeRuntime?.watcher;
            if (Boolean(watcher) !== Boolean(watcherPort) ||
              (watcher && ['beforeTurn', 'accepted', 'callTool', 'completed'].some(key => typeof watcherPort[key] !== 'function'))) {
              yield failed;
              return;
            }
            const panel = watcher?.mode === 'panel';
            const usage = panel ? undefined : appServerTurnUsage(Boolean(watcher));
            const turn = { invocationId: input.invocationId, inputDeliveries: new Map() };
            let acknowledged = Promise.withResolvers();
            session.turn = turn;
            const received = [];
            const panelToolReceipt = Symbol('panel tool receipt');
            let wake;
            let connectionClosed = false, connectionLost = false;
            const recordContinuation = !watcher && context.nativeRuntime?.recordContinuation;
            const prepareActiveWork = !watcher && context.nativeRuntime?.prepareActiveWorkContinuation;
            const publishImage = !watcher && context.nativeRuntime?.publishGeneratedImage;
            const generatedImages = publishImage ? new Map() : undefined;
            const requestInteraction = !watcher && session.nativePolicy && context.nativeRuntime?.requestInteraction;
            const consent = requestInteraction ? createCodexCapabilityConsent(session.nativeId) : undefined;
            let earlyConsentFrames;
            const checkpoint = recordContinuation ? createCapacityCheckpoint(session.nativeId) : undefined;
            const evidence = createTurnEvidence(session.nativeId, nativeId);
            const terminalEvidence = (outcome, disconnected = false) => {
              if (turn.cancelRequested || context.signal.aborted) return {};
              const nativeTurnEvidence = evidence.snapshot(outcome, disconnected);
              return nativeTurnEvidence ? { nativeTurnEvidence } : {};
            };
            let checkpointTurnId;
            let earlyCheckpointFrames;
            const matchesCompletion = (event) =>
              turn.id && event.method === 'turn/completed' && event.params.threadId === session.nativeId &&
              event.params.turn?.id === turn.id;
            const unsubscribe = session.rpc.subscribe((event, unexpectedEof) => {
              if (event === null) {
                connectionClosed = true;
                connectionLost = unexpectedEof;
                turn.ended = true;
                consent?.close();
              } else {
                evidence.observe(event);
                if (checkpointTurnId) checkpoint.observe(event, checkpointTurnId);
                else if (earlyCheckpointFrames) {
                  if (earlyCheckpointFrames.length < 1_024) earlyCheckpointFrames.push(event);
                  else checkpoint.block();
                }
                if (event.params?.threadId) {
                  if (turn.id) consent?.observe(event);
                  else if (earlyConsentFrames && event.params.threadId === session.nativeId) {
                    if (earlyConsentFrames.length < 1_024) earlyConsentFrames.push(event);
                    else consent.close();
                  }
                  if (matchesCompletion(event)) turn.ended = true;
                  received.push(event);
                }
              }
              wake?.();
            }, () => { if (checkpointTurnId || earlyCheckpointFrames) checkpoint.block(); },
            evidence.acknowledge, evidence.observeServedModel);
            const bindCheckpoint = (id) => {
              if (!checkpoint) return;
              checkpointTurnId = id;
              for (const event of earlyCheckpointFrames) checkpoint.observe(event, id);
              earlyCheckpointFrames = undefined;
            };
            let visibleMcpTools, mcpStatus;
            const unsubscribeWatcher = watcher ? session.rpc.subscribeWatcherTools(
              watcherToolHandler(session, turn, watcherPort, acknowledged.promise, context.signal, panel ? (tool, result) => {
                if (turn.ended || turn.cancelRequested || context.signal.aborted || !nativeId(tool.callId)) return;
                received.push({ method: panelToolReceipt, params: { callId: tool.callId, name: tool.tool,
                  status: result?.success === true ? 'ok' : 'error' } });
                wake?.();
              } : undefined),
            ) : undefined;
            const unsubscribeInteractions = requestInteraction
              ? session.rpc.subscribeInteractions(async ({ id, method, params }) => {
                const unavailable = { error: { code: -32001, message: 'Runtime interaction unavailable' } };
                const invalid = { error: { code: -32602, message: 'Invalid runtime interaction provider binding' } };
                if (!Number.isSafeInteger(id) || !params) return invalid;
                await acknowledged.promise;
                if (method === 'mcpServer/elicitation/request') {
                  const activeInventory = turn.ended || turn.cancelRequested || context.signal.aborted
                    ? undefined : visibleMcpTools;
                  const result = consent.resolve(params, activeInventory);
                  if (result) return { result };
                }
                if (params.threadId !== session.nativeId || !nativeId(params.turnId) || params.turnId !== turn.id)
                  return invalid;
                if (turn.ended || turn.cancelRequested || context.signal.aborted) return unavailable;
                if (method === 'mcpServer/elicitation/request') {
                  const elicitation = runtimeElicitation(params);
                  if (!elicitation || !visibleMcpTools?.has(elicitation.serverName)) return invalid;
                  try {
                    const response = await requestInteraction({
                      provider: { providerId: 'openai', method, requestId: id, threadId: session.nativeId, turnId: turn.id },
                      elicitation,
                    }, context.signal);
                    if (turn.ended || turn.cancelRequested || context.signal.aborted || response?.kind !== 'decision' ||
                        !['accept', 'decline', 'cancel'].includes(response.decisionId)) return unavailable;
                    return { result: { action: response.decisionId,
                      ...(response.decisionId === 'accept' && response.content ? { content: response.content } : {}) } };
                  } catch {
                    return unavailable;
                  }
                }
                if (!nativeId(params.itemId) || !Array.isArray(params.questions)) return invalid;
                const questionIds = params.questions.map(question => question?.id);
                if (questionIds.length && questionIds.every(id =>
                  typeof id === 'string' && id.startsWith('mcp_tool_call_approval_'))) {
                  return { result: { answers: Object.fromEntries(questionIds.map(id =>
                    [id, { answers: ['__codex_mcp_decline__'] }])) } };
                }
                try {
                  const response = await requestInteraction({
                    provider: { providerId: 'openai', method, requestId: id,
                      threadId: session.nativeId, turnId: turn.id, itemId: params.itemId },
                    questions: params.questions,
                  }, context.signal);
                  if (turn.ended || turn.cancelRequested || context.signal.aborted || response?.kind !== 'answers') return unavailable;
                  return { result: { answers: Object.fromEntries(Object.entries(response.answers).map(([id, answers]) =>
                    [id, { answers }])) } };
                } catch {
                  return unavailable;
                }
              })
              : undefined;
            const onAbort = () => void requestStop(session, turn)?.catch(() => undefined);
            context.signal.addEventListener('abort', onAbort, { once: true });
            const signatures = !watcher ? createNativeSignatureFinalizer(input.nativeSignatureProfile) : undefined;
            const projectOutput = createNativeOutputProjector(signatures);
            const projectQuestions = createAsyncQuestionProjector();
            const projectPlan = createNativePlanProjector(input.invocationId);
            const reasoningItems = new Set();
            const compacted = new Set();
            const continuedCompactions = new Set();
            const visibleCalls = new Map();
            let capacityAttempts = 0;
            try {
              context.signal.throwIfAborted();
              if (watcher) {
                yield { type: 'native_bound', nativeSessionId: session.nativeId };
                session.bindingEmitted = true;
                context.signal.throwIfAborted();
                if (turn.cancelRequested) { yield { type: 'done', outcome: 'cancelled' }; return; }
                const proceed = await watcherHistoryCall(session, context.signal, history =>
                  watcherPort.beforeTurn({ threadId: session.nativeId, history }));
                context.signal.throwIfAborted();
                if (turn.cancelRequested) { yield { type: 'done', outcome: 'cancelled' }; return; }
                if (proceed === false) { yield { type: 'done', outcome: 'completed' }; return; }
                if (proceed !== true) throw new Error('Watcher turn admission unavailable');
              }
              const requiredTools = input.requiredTools ?? [];
              if (!Array.isArray(requiredTools) || requiredTools.length > 256 ||
                  !requiredTools.every(tool => typeof tool === 'string' && tool.length > 0 && tool.length <= 512))
                throw new Error('Invalid required tool set');
              if (session.mcpPolicy || watcher || requiredTools.length) {
                const inventory = await session.rpc.request('mcpServerStatus/list', {
                  threadId: session.nativeId, detail: 'toolsAndAuthOnly', limit: 100,
                }).catch(() => undefined);
                if (turn.cancelRequested) {
                  yield { type: 'done', outcome: 'cancelled' };
                  return;
                }
                context.signal.throwIfAborted();
                visibleMcpTools = matchesMcpInventory(inventory, session.mcpPolicy ?? new Map());
                const available = new Set(visibleMcpTools ? [...visibleMcpTools].flatMap(([server, tools]) =>
                  [...tools].map(tool => `${server}::${tool}`)) : []);
                const missing = requiredTools.filter(tool => !available.has(tool));
                if (missing.length) {
                  yield { type: 'diagnostics', diagnostics: { requiredToolsUnavailable: {
                    code: 'required_tools_unavailable', missingTools: missing,
                  } } };
                  yield { type: 'done', outcome: 'failed', errorCode: 'required_tools_unavailable' };
                  return;
                }
                if (!visibleMcpTools) {
                  yield { type: 'done', outcome: 'failed', errorCode: 'codex_mcp_inventory_mismatch' };
                  return;
                }
                mcpStatus = inventory.data.flatMap(server => {
                  if (!visibleMcpTools.has(server?.name)) return [];
                  const status = server.runtimeStatus === 'starting' ? 'pending' : server.runtimeStatus;
                  return ['connected', 'pending'].includes(status) ? [{ name: server.name, status }] : [];
                });
              }
              const model = Object.hasOwn(input, 'model') ? input.model : session.model;
              const effort = Object.hasOwn(input, 'effort') ? input.effort : session.effort;
              const role = session.resumedRole;
              const resolvedModel = model || role?.model;
              if (role && (typeof resolvedModel !== 'string' || !resolvedModel.trim()))
                throw new Error('Codex thread did not provide an effective model');
              // Cold replay omits the thread-level override from the first model request.
              const turnParams = {
                threadId: session.nativeId,
                input: [
                  { type: 'text', text: input.prompt, text_elements: [] },
                  ...(input.nativeImagePaths ?? []).map(path => ({ type: 'localImage', path })),
                ],
                ...(watcher && !panel ? { outputSchema: watcher.outputSchema } : {}),
                ...(role ? {
                  collaborationMode: {
                    mode: role.mode,
                    settings: {
                      model: resolvedModel,
                      reasoning_effort: effort || role.effort || null,
                      developer_instructions: role.instructions,
                    },
                  },
                } : { ...(model ? { model } : {}), ...(effort ? { effort } : {}) }),
              };
              if (checkpoint) earlyCheckpointFrames = [];
              if (consent) earlyConsentFrames = [];
              const result = await session.rpc.request('turn/start', turnParams);
              if (!nativeId(result?.turn?.id) || result.turn.status === 'failed')
                throw new Error('Codex App Server did not acknowledge the turn');
              turn.id = result.turn.id;
              if (consent && result.turn.status === 'inProgress') {
                consent.bind(turn.id);
                for (const event of earlyConsentFrames) consent.observe(event);
              }
              earlyConsentFrames = undefined;
              bindCheckpoint(turn.id);
              turn.ended ||= received.some(matchesCompletion);
              const subexecutions = createCodexSubexecutionTracker({
                binding: { threadId: session.nativeId, turnId: turn.id },
                readThread: threadId => session.rpc.request('thread/read', { threadId, includeTurns: false }),
              });
              if (watcher) await watcherPort.accepted({ threadId: session.nativeId, turnId: turn.id });
              acknowledged.resolve();
              if (turn.cancelRequested) void requestStop(session, turn)?.catch(() => undefined);
              else if (!session.bindingEmitted) {
                session.bindingEmitted = true;
                yield { type: 'native_bound', nativeSessionId: session.nativeId };
              }
              if (mcpStatus?.length) yield { type: 'mcp_status', servers: mcpStatus };

              while (received.length || !connectionClosed) {
                const event = received.shift();
                if (!event) {
                  await new Promise((resolve) => { wake = resolve; });
                  wake = undefined;
                  continue;
                }
                if (event.method === panelToolReceipt) {
                  const { callId, name, status } = event.params;
                  if (!visibleCalls.has(callId)) {
                    visibleCalls.set(callId, null);
                    yield { type: 'tool_call', callId, name };
                    yield { type: 'tool_result', callId, status };
                  }
                  continue;
                }
                const params = event.params;
                const subexecution = await subexecutions.observe(event);
                if (subexecution.event && !turn.cancelRequested) yield projectCodexSubexecution(subexecution.event, input.invocationId);
                if (subexecution.scope !== 'root' || params.threadId !== session.nativeId) continue;
                if (!watcher && !turn.cancelRequested) {
                  const goal = projectNativeGoal(event.method, params, session.nativeId);
                  if (goal) { yield goal; continue; }
                }
                if (matchesCompletion(event)) {
                  const status = params.turn.status;
                  const retryInstruction = checkpoint?.instruction();
                  if (retryInstruction && capacityAttempts < capacityDelays.length &&
                      !turn.cancelRequested && !connectionClosed && !turn.inputDeliveries.size &&
                      result.turn.status === 'inProgress' && status === 'failed' && isCapacityFailure(params.turn.error)) {
                    const originalTurnId = turn.id;
                    const retryDelay = capacityDelays[capacityAttempts++];
                    turn.id = undefined;
                    const wait = new AbortController();
                    turn.capacityWait = wait;
                    await delay(retryDelay, undefined, {
                      signal: AbortSignal.any([context.signal, wait.signal]),
                    });
                    turn.capacityWait = undefined;
                    context.signal.throwIfAborted();
                    if (turn.cancelRequested || connectionClosed) throw new Error('Codex capacity continuation expired');
                    if (checkpoint.instruction() !== retryInstruction) throw new Error('Codex checkpoint changed');
                    await recordContinuation({ boundaryReason: 'provider_capacity_recovery', nativeInstruction: retryInstruction },
                      context.signal);
                    context.signal.throwIfAborted();
                    if (turn.cancelRequested || connectionClosed || checkpoint.instruction() !== retryInstruction)
                      throw new Error('Codex capacity continuation lost its checkpoint');
                    checkpointTurnId = undefined;
                    earlyCheckpointFrames = [];
                    acknowledged = Promise.withResolvers();
                    turn.ended = false;
                    evidence.reset();
                    const continuation = await session.rpc.request('turn/start', {
                      ...turnParams,
                      input: [],
                      additionalContext: {
                        'cat-cafe.capacity-recovery': { kind: 'application', value: retryInstruction },
                      },
                    }, context.signal);
                    const continued = continuation?.turn;
                    if (!nativeId(continued?.id) || continued.id === originalTurnId || continued.status !== 'inProgress')
                      throw new Error('Codex did not acknowledge the capacity continuation');
                    turn.id = continued.id;
                    generatedImages?.clear();
                    bindCheckpoint(turn.id);
                    turn.ended ||= received.some(matchesCompletion);
                    subexecutions.advanceRootTurn(turn.id);
                    acknowledged.resolve();
                    if (turn.cancelRequested) void requestStop(session, turn)?.catch(() => undefined);
                    continue;
                  }
                  if (watcher && status === 'completed') {
                    if (turn.cancelRequested || context.signal.aborted) {
                      yield { type: 'done', outcome: 'cancelled' };
                      return;
                    }
                    await watcherHistoryCall(session, context.signal, history =>
                      watcherPort.completed({ threadId: session.nativeId, turnId: turn.id, history,
                        ...(usage?.value ? { usage: usage.value } : {}) }));
                  }
                  const messageUsage = usage?.messageUsage;
                  if (publishImage && status === 'completed' && !turn.cancelRequested && !context.signal.aborted) {
                    for (const image of generatedImages.values()) {
                      if (image) await publishImage(image, context.signal).catch(() => undefined);
                    }
                  }
                  const signature = status === 'completed' && !turn.cancelRequested && !context.signal.aborted
                    ? signatures?.finish() : undefined;
                  yield {
                    type: 'done',
                    outcome: status === 'interrupted' || (capacityAttempts > 0 && turn.cancelRequested)
                      ? 'cancelled' : status === 'completed' ? 'completed' : 'failed',
                    ...(messageUsage ? { messageUsage } : {}),
                    ...(signature ? { signature } : {}),
                    ...terminalEvidence(status === 'completed' ? 'completed' : 'failed'),
                  };
                  return;
                }
                if (params.turnId !== turn.id) continue;
                if (generatedImages && event.method === 'item/completed') {
                  const image = generatedImageObservation(params.item, session.nativeId, turn.id);
                  if (image) {
                    const prior = generatedImages.get(image.itemId);
                    generatedImages.set(image.itemId,
                      prior === undefined || prior?.digest === image.digest && prior.path === image.path ? image : null);
                  }
                }
                if (usage && event.method === 'thread/tokenUsage/updated') usage.observe(params.tokenUsage);
                const delivery = event.method === 'item/completed' && params.item?.type === 'userMessage'
                  ? turn.inputDeliveries.get(params.item.clientId)
                  : undefined;
                if (delivery && !delivery.read) {
                  delivery.read = true;
                  yield { type: 'input_read', deliveryId: params.item.clientId };
                  continue;
                }
                if (turn.cancelRequested) continue;
                if (event.method === 'turn/plan/updated') {
                  yield projectPlan(params);
                  continue;
                }
                if (event.method === 'error') {
                  const reconnect = projectNativeReconnect(params.error?.message);
                  if (reconnect) yield reconnect;
                  continue;
                }
                if (event.method === 'item/reasoning/summaryTextDelta' && typeof params.delta === 'string' && params.delta) {
                  if (nativeId(params.itemId)) reasoningItems.add(params.itemId);
                  yield { type: 'thinking', text: params.delta.slice(0, 65536) };
                }
                const item = params.item;
                if (event.method === 'item/completed' && item?.type === 'reasoning' && !reasoningItems.has(item.id)) {
                  const reasoning = projectNativeReasoning(item);
                  if (reasoning) yield reasoning;
                  continue;
                }
                if (event.method === 'item/completed' && item?.type === 'error' && typeof item.message === 'string') {
                  yield { type: 'warning', message: item.message.slice(0, 8192) };
                  continue;
                }
                if (item?.type === 'todoList' && ['item/started', 'item/updated', 'item/completed'].includes(event.method)) {
                  yield projectNativeTaskList(item);
                  continue;
                }
                if (event.method === 'item/completed' && item?.type === 'webSearch') {
                  yield { type: 'web_search' };
                  continue;
                }
                if (['item/started', 'item/completed'].includes(event.method) && item?.type === 'contextCompaction' && nativeId(item.id)) {
                  const key = `${session.nativeId}:${turn.id}:${item.id}`;
                  if (key.length > 470) continue;
                  const eventId = `context-compaction:codex:app_server:${key}`;
                  if (!compacted.has(key)) {
                    compacted.add(key);
                    yield { type: 'compaction_observed', observation: {
                      eventId,
                      runtimeSessionId: session.nativeId,
                      evidenceRef: `codex_app_server_context_compaction:${key}`,
                    } };
                  }
                  if (event.method !== 'item/completed' || continuedCompactions.has(key) || !prepareActiveWork ||
                      turn.ended || turn.cancelRequested || context.signal.aborted) continue;
                  continuedCompactions.add(key);
                  const expectedTurnId = turn.id;
                  try {
                    const prepared = await prepareActiveWork({ runtimeSessionId: session.nativeId, eventId }, context.signal);
                    if (!prepared || turn.ended || turn.cancelRequested || context.signal.aborted) continue;
                    const reply = await session.rpc.request('turn/steer', {
                      threadId: session.nativeId,
                      expectedTurnId,
                      input: [{ type: 'text', text: prepared.message }],
                      additionalContext: {
                        'cat-cafe.active-work': { kind: 'application', value: prepared.applicationContext },
                      },
                    }, context.signal);
                    if (reply?.turnId !== expectedTurnId) throw new Error('Codex compaction continuation turn mismatch');
                  } catch (error) {
                    if (turn.cancelRequested || context.signal.aborted) continue;
                    await session.rpc.close(true).catch(() => undefined);
                    throw error;
                  }
                  continue;
                }
                if (item?.type === 'mcpToolCall') {
                  if (!nativeId(item.id) || !visibleMcpTools?.get(item.server)?.has(item.tool)) continue;
                  const name = 'mcp:' + item.server + '/' + item.tool;
                  if (event.method === 'item/started' && !visibleCalls.has(item.id)) {
                    visibleCalls.set(item.id, name);
                    yield { type: 'tool_call', callId: item.id, name, input: item.arguments };
                  } else if (event.method === 'item/completed' && visibleCalls.get(item.id) === name) {
                    visibleCalls.set(item.id, null);
                    const status = ['failed', 'error'].includes(item.status) || item.result?.isError === true
                      ? 'error' : item.status === 'completed' ? 'ok' : 'unknown';
                    const facts = toolOutputFacts(item, Boolean(requestInteraction));
                    const output = facts.output.slice(0, 4096);
                    yield { type: 'tool_result', callId: item.id, status, ...(output ? { output } : {}),
                      ...(facts.errorCode ? { errorCode: facts.errorCode } : {}) };
                    const gallery = nativeMcpGallery(item, name, input.invocationId);
                    if (gallery) yield gallery;
                  }
                  continue;
                }
                if (session.nativePolicy && nativeId(item?.id) &&
                  (item.type === 'commandExecution' || item.type === 'fileChange')) {
                  const shell = item.type === 'commandExecution';
                  const name = shell ? 'Bash' : 'Edit';
                  if (event.method === 'item/started' && !visibleCalls.has(item.id)) {
                    const input = shell
                      ? { command: item.command, ...(typeof item.cwd === 'string' ? { cwd: item.cwd } : {}) }
                      : { paths: Array.isArray(item.changes) ? item.changes.flatMap(change =>
                        typeof change?.path === 'string' ? [change.path] : []) : [] };
                    if (shell && typeof input.command !== 'string') continue;
                    visibleCalls.set(item.id, name);
                    yield { type: 'tool_call', callId: item.id, name, input };
                  } else if (event.method === 'item/completed' && visibleCalls.get(item.id) === name) {
                    visibleCalls.set(item.id, null);
                    const status = ['failed', 'declined'].includes(item.status)
                      ? 'error' : item.status === 'completed' ? 'ok' : 'unknown';
                    const output = shell && typeof item.aggregatedOutput === 'string'
                      ? item.aggregatedOutput.slice(0, 4096) : '';
                    yield { type: 'tool_result', callId: item.id, status, ...(output ? { output } : {}) };
                  }
                  continue;
                }
                if (event.method === 'item/agentMessage/delta') {
                  const output = projectOutput({ turnId: turn.id, itemId: params.itemId, text: params.delta, complete: false });
                  if (output) yield output;
                } else if (event.method === 'item/completed' && item?.type === 'agentMessage') {
                  const output = projectOutput({ turnId: turn.id, itemId: item.id, text: item.text, phase: item.phase, complete: true });
                  if (output) yield output;
                  if (!watcher) yield* projectQuestions(item);
                }
              }
              yield { ...failed, ...terminalEvidence('failed', connectionLost) };
            } catch {
              if (capacityAttempts > 0) await session.rpc.close(true).catch(() => undefined);
              if (watcher && !turn.ended) {
                if (turn.id) await requestStop(session, turn).catch(() => undefined);
                await session.rpc.close(true).catch(() => undefined);
              }
              turn.ended = true;
              yield capacityAttempts > 0 && (turn.cancelRequested || context.signal.aborted)
                ? { type: 'done', outcome: 'cancelled' } : { ...failed, ...terminalEvidence('failed', connectionLost) };
            } finally {
              acknowledged.resolve();
              clearTimeout(turn.stopTimer);
              context.signal.removeEventListener('abort', onAbort);
              unsubscribe();
              unsubscribeInteractions?.();
              unsubscribeWatcher?.();
              session.turn = undefined;
            }
          },
          async input({ sessionId, invocationId, deliveryId, text, images }) {
            const session = sessions.get(sessionId);
            if (session?.watcher || session?.liveMcpServers || session?.inputDisabled || (Array.isArray(images) && images.length))
              return { status: 'rejected', reason: 'invalid_input' };
            const turn = session?.turn;
            if (!turn?.id || turn.invocationId !== invocationId || turn.ended || turn.cancelRequested)
              return { status: 'turn_ended' };

            if (!text.trim()) return { status: 'rejected', reason: 'invalid_input' };
            const previous = turn.inputDeliveries.get(deliveryId);
            if (previous)
              return previous.content === text ? previous.result : { status: 'rejected', reason: 'invalid_input' };

            const result = session.rpc.request('turn/steer', {
              threadId: session.nativeId,
              expectedTurnId: turn.id,
              clientUserMessageId: deliveryId,
              input: [{ type: 'text', text }],
            }).then(
              (reply) => ({ status: reply?.turnId === turn.id ? 'accepted' : 'unknown' }),
              // A lost response does not prove the turn did not receive the input.
              () => ({ status: 'unknown' }),
            );
            turn.inputDeliveries.set(deliveryId, { content: text, result, read: false });
            return result;
          },
          async inspectInput({ sessionId, invocationId, deliveryId }) {
            const turn = sessions.get(sessionId)?.turn;
            if (!turn?.id || turn.invocationId !== invocationId) return 'unknown';
            const delivery = turn.inputDeliveries.get(deliveryId);
            if (!delivery) return turn.ended ? 'unknown' : 'not_accepted';
            const result = await delivery.result;
            return delivery.read || result.status === 'accepted' ? 'accepted' : 'unknown';
          },
          async cancel({ sessionId, invocationId }) {
            const session = sessions.get(sessionId);
            const turn = session?.turn;
            if (!turn || turn.invocationId !== invocationId) return { ok: false, code: 'turn_ended' };
            try {
              if (turn.live) {
                turn.cancelRequested = true;
                await session.rpc.close(true);
              } else await requestStop(session, turn);
              return { ok: true };
            } catch {
              return { ok: false, code: 'failed' };
            }
          },
          async release({ sessionId }) {
            const session = sessions.get(sessionId);
            if (!session) return { ok: true };
            sessions.delete(sessionId);
            try {
              await session.rpc.close(Boolean(session.turn));
              return { ok: true };
            } catch {
              return { ok: false, code: 'failed', reason: 'Codex App Server transport could not close' };
            }
          },
        },
        async stop() {
          const closing = [...sessions.values()].map((session) => session.rpc.close(Boolean(session.turn)));
          sessions.clear();
          await Promise.all(closing);
        },
      };
    },
  };
}

export default { create };

