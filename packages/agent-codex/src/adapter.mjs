import { detectAppServer } from './app-server/detect.mjs';
import { parseCodexModelCatalog } from './model-catalog.mjs';
import { codexNativeLaunch, codexNativeOptions, detectCodexNative } from './native-configuration.mjs';
import { parseCodexQuota } from './quota.mjs';
import { runDeclaredExec } from './declared-exec.mjs';
import { createNativeOutputProjector } from './native-output.mjs';
import { readCliContext } from './cli-context.mjs';
import { createNativeSignatureFinalizer } from './native-signature.mjs';
import { createAsyncQuestionProjector } from './native-question.mjs';
import { projectNativeReasoning, projectNativeReconnect, projectNativeTaskList } from './native-progress.mjs';
import { nativeMcpGallery, toolOutputFacts } from './native-tool-output.mjs';

const unavailable = { status: 'unavailable', reason: 'native_runtime_port_unavailable' };

function projectUsage(raw) {
  const tokenCounts = [
    ['inputTokens', raw?.input_tokens],
    ['outputTokens', raw?.output_tokens],
    ['cacheReadTokens', raw?.cached_input_tokens],
  ].filter(([, value]) => Number.isSafeInteger(value) && value >= 0);
  return Object.fromEntries(tokenCounts);
}

function create() {
  return {
    start() {
      const sessions = new Map();
      const turns = new Map();
      return {
        actions: {
          describe: () => ({ title: 'Codex' }),
          login: () => ['-c', 'cli_auth_credentials_store="file"', 'login'],
          async catalog(_input, context) {
            const nativeRuntime = context?.nativeRuntime;
            if (!nativeRuntime?.readCatalog) throw new Error('catalog_unavailable');
            const catalog = parseCodexModelCatalog(await nativeRuntime.readCatalog(context.signal));
            const native = await codexNativeOptions({}, context);
            return {
              ...catalog,
              ...(native.configuredModel && {
                defaultModel: native.configuredModel,
                defaultModelLabel: native.configuredModel,
                defaultModelSource: 'tool_config',
              }),
              ...(native.configuredEffort && {
                defaultEffort: native.configuredEffort,
                defaultEffortLabel: native.configuredEffort,
                defaultEffortSource: 'tool_config',
              }),
              ...(native.defaultServiceTier && {
                defaultServiceTier: native.defaultServiceTier,
                defaultServiceTierLabel: native.defaultServiceTierLabel,
              }),
            };
          },
          async quota(_input, context) {
            const request = context?.nativeRuntime?.requestJson;
            if (!request) throw new Error('quota_unavailable');
            const result = await request({ requestId: 'quota', body: {} }, context.signal);
            if (result.status < 200 || result.status >= 300 || !result.payload) throw new Error('quota_unavailable');
            return parseCodexQuota(result.payload);
          },
          async detect(input, context) {
            const state = input.planId ? await detectAppServer(input, context, 0) : undefined;
            return (await detectCodexNative(context, false, state)) ?? unavailable;
          },
          options: codexNativeOptions,
          async openSession(input, context) {
            const runtime = context?.nativeRuntime;
            if (!runtime?.prepare) return { ok: false, code: 'failed', reason: unavailable.reason };
            if (!input.instructions.trim()) return { ok: false, code: 'failed', reason: 'Codex identity is empty' };
            const nativeSessionId = input.resume?.nativeSessionId;
            const prepared = await runtime.prepare({
              hostSessionId: input.sessionId,
              resumeNativeSessionId: nativeSessionId,
              instructions: input.instructions,
            }, context.signal);
            const scopedMcpServer = prepared.scopedMcpServer;
            const allowTools = (prepared.readOnly === false || Boolean(prepared.allowTools)) && !scopedMcpServer;
            if (nativeSessionId && (scopedMcpServer || (!allowTools && prepared.nativeSessionId !== nativeSessionId)))
              return { ok: false, code: 'resume_unavailable', reason: 'Codex session identity unavailable' };
            sessions.set(input.sessionId, {
              nativeSessionId,
              model: input.model,
              cwd: input.cwd,
              instructions: input.instructions,
              scopedMcpServer,
              allowTools,
            });
            const binding = nativeSessionId ? { state: 'bound', nativeSessionId } : { state: 'pending_first_input' };
            return { ok: true, binding };
          },
          async *startTurn(input, context) {
            const runtime = context?.nativeRuntime;
            const session = sessions.get(input.sessionId);
            if ((!runtime?.run && !runtime?.openProcess) || !session || turns.has(input.sessionId) ||
                (session.scopedMcpServer && session.nativeSessionId))
              throw new Error('Codex session unavailable');
            const controller = new AbortController();
            const signal = AbortSignal.any([context.signal, controller.signal]);
            turns.set(input.sessionId, { invocationId: input.invocationId, controller });
            let completed = false;
            let failed = false;
            let usage;
            let contextUsage;
            let sawAppend = false;
            const signatures = !session.scopedMcpServer ? createNativeSignatureFinalizer(input.nativeSignatureProfile) : undefined;
            const projectOutput = createNativeOutputProjector(signatures);
            const projectQuestions = createAsyncQuestionProjector();
            let nativeTurnId;
            const scopedCalls = new Map();
            try {
              let stream;
              if (runtime.openProcess) {
                const prepared = await runtime.prepare({ hostSessionId: input.sessionId }, signal);
                session.allowTools = prepared.readOnly === false && !session.scopedMcpServer;
                const planId = session.scopedMcpServer
                  ? 'codex-exec-scoped'
                  : prepared.readOnly ? 'codex-exec-readonly' : 'codex-exec';
                stream = runDeclaredExec(input, runtime, signal, planId);
              } else {
                const args = session.nativeSessionId ? ['exec', 'resume', session.nativeSessionId] : ['exec'];
                args.push('--json', '-c', `developer_instructions=${JSON.stringify(session.instructions)}`);
                if (session.model) args.push('--model', session.model);
                args.push('--', '-');
                const nativeLaunch = await codexNativeLaunch(runtime.launchPreferences, session.model, session.cwd, signal);
                stream = await runtime.run({
                  hostSessionId: input.sessionId, args, stdin: input.prompt, ...(nativeLaunch && { nativeLaunch }),
                }, signal);
              }
              for await (const frame of stream) {
                if (frame.kind === 'exit') {
                  const outcome = signal.aborted ? 'cancelled' : completed && !failed ? 'completed' : 'failed';
                  if (outcome === 'completed' && contextUsage) usage = { ...usage, ...contextUsage };
                  const signature = outcome === 'completed' ? signatures?.finish() : undefined;
                  yield { type: 'done', outcome, ...(usage ? { messageUsage: usage } : {}), ...(signature ? { signature } : {}) };
                  return;
                }
                if (signal.aborted) continue;
                if (frame.kind === 'session_file_append') {
                  contextUsage = !sawAppend && completed && !failed && frame.nativeSessionId === session.nativeSessionId
                    ? readCliContext(frame, session.nativeSessionId, input.prompt, nativeTurnId) : undefined;
                  sawAppend = true;
                  continue;
                }
                const value = frame.value;
                if (value?.item?.type === 'todo_list' && ['item.started', 'item.updated', 'item.completed'].includes(value.type)) {
                  yield projectNativeTaskList(value.item);
                  continue;
                }
                if (value?.type === 'item.completed' && value.item?.type === 'web_search') {
                  yield { type: 'web_search' };
                  continue;
                }
                if (value?.type === 'error') {
                  const reconnect = projectNativeReconnect(value.message);
                  if (reconnect) yield reconnect;
                  continue;
                }
                if (value?.type === 'item.completed' && value.item?.type === 'reasoning') {
                  const reasoning = projectNativeReasoning(value.item);
                  if (reasoning) yield reasoning;
                  continue;
                }
                if (value?.type === 'item.completed' && value.item?.type === 'error' && typeof value.item.message === 'string') {
                  yield { type: 'warning', message: value.item.message.slice(0, 8192) };
                  continue;
                }
                if (value?.type === 'thread.started' && typeof value.thread_id === 'string' && value.thread_id) {
                  if (session.nativeSessionId && session.nativeSessionId !== value.thread_id)
                    throw new Error('Unexpected Codex native session');
                  if (!session.nativeSessionId) {
                    session.nativeSessionId = value.thread_id;
                    if (!session.scopedMcpServer) yield { type: 'native_bound', nativeSessionId: value.thread_id };
                  }
                } else if (
                  value?.item?.type === 'mcp_tool_call' &&
                  (session.scopedMcpServer ? value.item.server === session.scopedMcpServer : session.allowTools)
                ) {
                  const { id, server, tool, arguments: args, result, status, error } = value.item;
                  if (typeof id !== 'string' || !id || id.length > 512 || typeof tool !== 'string' || !tool) continue;
                  const name = 'mcp:' + (server || 'mcp') + '/' + tool;
                  if (name.length > 512) continue;
                  if (value.type === 'item.started' && !scopedCalls.has(id)) {
                    scopedCalls.set(id, name);
                    yield { type: 'tool_call', callId: id, name, ...(args === undefined ? {} : { input: args }) };
                  } else if (
                    value.type === 'item.completed' &&
                    (scopedCalls.get(id) === name || (session.allowTools && !scopedCalls.has(id)))
                  ) {
                    scopedCalls.set(id, null);
                    const facts = toolOutputFacts({ server, tool, result, error, status }, false);
                    const output = facts.output.slice(0, 8192);
                    const resultStatus = status === 'failed' || status === 'error' || result?.isError === true
                      ? 'error'
                      : status === 'completed' ? 'ok' : 'unknown';
                    yield { type: 'tool_result', callId: id, status: resultStatus, ...(output ? { output } : {}),
                      ...(facts.errorCode ? { errorCode: facts.errorCode } : {}) };
                    const gallery = nativeMcpGallery(value.item, name, input.invocationId);
                    if (gallery) yield gallery;
                  }
                } else if (session.allowTools && value?.item?.type === 'command_execution') {
                  const { id, command, aggregated_output, exit_code, status } = value.item;
                  if (typeof id !== 'string' || !id || id.length > 512) continue;
                  if (value.type === 'item.started' && !scopedCalls.has(id)) {
                    scopedCalls.set(id, 'bash');
                    yield { type: 'tool_call', callId: id, name: 'bash', ...(typeof command === 'string' ? { input: { command } } : {}) };
                  } else if (value.type === 'item.completed') {
                    scopedCalls.set(id, null);
                    const failedCmd = status === 'failed' || (typeof exit_code === 'number' && exit_code !== 0);
                    const output = typeof aggregated_output === 'string' ? aggregated_output.slice(0, 8192) : '';
                    yield { type: 'tool_result', callId: id, status: failedCmd ? 'error' : 'ok', ...(output ? { output } : {}) };
                  }
                } else if (session.allowTools && value?.item?.type === 'file_change') {
                  const { id, status } = value.item;
                  if (typeof id !== 'string' || !id || id.length > 512) continue;
                  const completedChange = value.type === 'item.completed';
                  if (value.type !== 'item.started' && !completedChange) continue;
                  const current = scopedCalls.get(id);
                  if (current === undefined) {
                    scopedCalls.set(id, 'file_change');
                    yield { type: 'tool_call', callId: id, name: 'file_change' };
                  } else if (current !== 'file_change') continue;
                  if (completedChange) {
                    scopedCalls.set(id, null);
                    const resultStatus = status === 'completed' ? 'ok'
                      : ['failed', 'error', 'declined'].includes(status) ? 'error' : 'unknown';
                    yield { type: 'tool_result', callId: id, status: resultStatus };
                  }
                } else if (value?.type === 'turn.started') {
                  nativeTurnId = value.turn_id;
                } else if (value?.type === 'item.agent_message.delta' && typeof value.item_id === 'string') {
                  const output = projectOutput({ turnId: nativeTurnId, itemId: value.item_id, text: value.delta, complete: false });
                  if (output) yield output;
                } else if (value?.type === 'item.completed' && value.item?.type === 'agent_message') {
                  const { id, text, phase } = value.item;
                  const output = projectOutput({ turnId: nativeTurnId, itemId: id, text, phase, complete: true });
                  if (output) yield output;
                  if (!session.scopedMcpServer) yield* projectQuestions(value.item);
                } else if (value?.type === 'turn.completed') {
                  usage = projectUsage(value.usage);
                  completed = true;
                } else if (value?.type === 'turn.failed') {
                  failed = true;
                  const msg = typeof value.error?.message === 'string' ? value.error.message.trim() : '';
                  if (msg) yield { type: 'error', code: 'turn_failed', disposition: 'terminal', message: msg.slice(0, 600) };
                }
              }
            } finally {
              turns.delete(input.sessionId);
            }
          },
          cancel(input) {
            const turn = turns.get(input.sessionId);
            if (!turn || turn.invocationId !== input.invocationId) return { ok: false, code: 'turn_ended' };
            turn.controller.abort();
            return { ok: true };
          },
          release(input) {
            turns.get(input.sessionId)?.controller.abort();
            sessions.delete(input.sessionId);
            return { ok: true };
          },
        },
        stop() {
          for (const turn of turns.values()) turn.controller.abort();
          turns.clear();
          sessions.clear();
        },
      };
    },
  };
}

export default { create };
