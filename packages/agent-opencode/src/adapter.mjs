import { discoveryActions } from './discovery.mjs';

const portMissing = { status: 'unavailable', reason: 'native_runtime_port_unavailable' };
const tokens = (value) => Number.isSafeInteger(value) && value >= 0;

function create() {
  return {
    start() {
      const sessions = new Map();
      const turns = new Map();
      return {
        actions: {
          ...discoveryActions,
          describe: () => ({ title: 'OpenCode' }),
          async detect(_input, context) {
            const state = (await context?.nativeRuntime?.inspect?.(context.signal)) ?? portMissing;
            return state;
          },
          async openSession(input, context) {
            const runtime = context?.nativeRuntime;
            if (!runtime?.acp) return { ok: false, code: 'failed', reason: portMissing.reason };
            if (!input.instructions.trim()) return { ok: false, code: 'failed', reason: 'OpenCode identity is empty' };
            const opened = await runtime.acp.open(
              {
                hostSessionId: input.sessionId,
                resumeNativeSessionId: input.resume?.nativeSessionId,
              },
              context.signal,
            );
            if (!opened.ok) {
              return {
                ok: false,
                code: opened.code === 'resume_unavailable' ? 'resume_unavailable' : 'failed',
                reason: opened.reason || 'OpenCode ACP session is unavailable',
              };
            }
            sessions.set(input.sessionId, { nativeSessionId: opened.nativeSessionId });
            return { ok: true, binding: { state: 'bound', nativeSessionId: opened.nativeSessionId } };
          },
          async *startTurn(input, context) {
            const session = sessions.get(input.sessionId);
            const acp = context?.nativeRuntime?.acp;
            if (!session || !acp || turns.has(input.sessionId)) throw new Error('OpenCode session unavailable');
            const controller = new AbortController();
            const signal = context.signal ? AbortSignal.any([context.signal, controller.signal]) : controller.signal;
            turns.set(input.sessionId, { invocationId: input.invocationId, controller });
            const startedCalls = new Set();
            const messageUsage = {};
            let seen = false;
            try {
              const stream = await acp.prompt({ hostSessionId: input.sessionId, prompt: input.prompt }, signal);
              for await (const frame of stream) {
                if (frame.kind === 'terminal') {
                  const canceled = signal.aborted || frame.stopReason === 'cancelled';
                  const completed = frame.finalResponse && frame.stopReason === 'end_turn' && seen;
                  const { inputTokens, outputTokens, totalTokens, cachedReadTokens } = frame.usage ?? {};
                  if (tokens(inputTokens)) {
                    const input = inputTokens + (tokens(cachedReadTokens) ? cachedReadTokens : 0);
                    if (tokens(input)) {
                      messageUsage.inputTokens = input;
                      messageUsage.lastTurnInputTokens = input;
                    }
                  }
                  if (tokens(outputTokens)) messageUsage.outputTokens = outputTokens;
                  if (tokens(totalTokens)) messageUsage.totalTokens = totalTokens;
                  if (tokens(cachedReadTokens)) messageUsage.cacheReadTokens = cachedReadTokens;
                  yield {
                    type: 'done',
                    outcome: canceled ? 'cancelled' : completed ? 'completed' : 'failed',
                    ...(Object.keys(messageUsage).length ? { messageUsage } : {}),
                  };
                  return;
                }
                if (frame.update.sessionId !== session.nativeSessionId)
                  throw new Error('Unexpected OpenCode ACP session');
                if (signal.aborted) continue;
                const update = frame.update.update;
                if (update?.sessionUpdate === 'usage_update') {
                  if (tokens(update.used)) messageUsage.contextUsedTokens = update.used;
                  if (tokens(update.size) && update.size > 0) messageUsage.contextWindowSize = update.size;
                  if (update.cost?.currency === 'USD' && Number.isFinite(update.cost.amount) && update.cost.amount >= 0)
                    messageUsage.costUsd = update.cost.amount;
                } else if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text' && update.content.text) {
                  seen = true;
                  yield { type: 'output', text: update.content.text };
                } else if (update?.sessionUpdate === 'tool_call' && typeof update.toolCallId === 'string' && update.toolCallId) {
                  const callId = update.toolCallId.slice(0, 512);
                  startedCalls.add(callId);
                  yield {
                    type: 'tool_call',
                    callId,
                    name: String(update.title || update.kind || 'tool').slice(0, 512),
                    ...(update.rawInput === undefined ? {} : { input: update.rawInput }),
                  };
                } else if (
                  update?.sessionUpdate === 'tool_call_update' &&
                  typeof update.toolCallId === 'string' &&
                  update.toolCallId &&
                  (update.status === 'completed' || update.status === 'failed')
                ) {
                  const callId = update.toolCallId.slice(0, 512);
                  if (!startedCalls.has(callId)) {
                    startedCalls.add(callId);
                    yield {
                      type: 'tool_call',
                      callId,
                      name: String(update.title || update.kind || 'tool').slice(0, 512),
                    };
                  }
                  const textOut = Array.isArray(update.content)
                    ? update.content
                        .map((entry) => (typeof entry?.content?.text === 'string' ? entry.content.text : typeof entry?.text === 'string' ? entry.text : ''))
                        .filter(Boolean)
                        .join('\n')
                    : typeof update.rawOutput === 'string'
                      ? update.rawOutput
                      : '';
                  yield {
                    type: 'tool_result',
                    callId,
                    status: update.status === 'failed' ? 'error' : 'ok',
                    ...(textOut ? { output: textOut.slice(0, 8192) } : {}),
                  };
                }
              }
            } catch (error) {
              if (!signal.aborted) throw error;
            } finally {
              turns.delete(input.sessionId);
            }
            yield { type: 'done', outcome: signal.aborted ? 'cancelled' : 'failed' };
          },
          cancel(input) {
            const turn = turns.get(input.sessionId);
            if (!turn || turn.invocationId !== input.invocationId) return { ok: false, code: 'turn_ended' };
            turn.controller.abort();
            return { ok: true };
          },
          async release(input, context) {
            turns.get(input.sessionId)?.controller.abort();
            sessions.delete(input.sessionId);
            await context?.nativeRuntime?.acp?.release?.(input.sessionId);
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
