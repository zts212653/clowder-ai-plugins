import { projectAcpSplitToolUpdates } from '../../acp-runtime-utils/src/tool-events.mjs';
import { isAcpTokenCount, projectAcpContextUsage } from '../../acp-runtime-utils/src/usage.mjs';
import { discoveryActions } from './discovery.mjs';

const portMissing = { status: 'unavailable', reason: 'native_runtime_port_unavailable' };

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
                  if (isAcpTokenCount(inputTokens)) {
                    const input = inputTokens + (isAcpTokenCount(cachedReadTokens) ? cachedReadTokens : 0);
                    if (isAcpTokenCount(input)) {
                      messageUsage.inputTokens = input;
                      messageUsage.lastTurnInputTokens = input;
                    }
                  }
                  if (isAcpTokenCount(outputTokens)) messageUsage.outputTokens = outputTokens;
                  if (isAcpTokenCount(totalTokens)) messageUsage.totalTokens = totalTokens;
                  if (isAcpTokenCount(cachedReadTokens)) messageUsage.cacheReadTokens = cachedReadTokens;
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
                  Object.assign(messageUsage, projectAcpContextUsage(update));
                  if (update.cost?.currency === 'USD' && Number.isFinite(update.cost.amount) && update.cost.amount >= 0)
                    messageUsage.costUsd = update.cost.amount;
                } else if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text' && update.content.text) {
                  seen = true;
                  yield { type: 'output', text: update.content.text };
                } else if (update) {
                  yield* projectAcpSplitToolUpdates(update, startedCalls);
                }
              }
            } catch (error) {
              if (!signal.aborted) throw error;
            } finally {
              turns.delete(input.sessionId);
            }
            yield { type: 'done', outcome: signal.aborted ? 'cancelled' : 'failed' };
          },
          async compact(_input, { nativeRuntime, signal }) {
            if (!nativeRuntime?.executeControl) throw new Error('OpenCode ACP compaction is unavailable');
            let started;
            return nativeRuntime.executeControl(signal, ({ messageId, status }) => {
              if (status === 'started') started = messageId;
              if (messageId !== started) return false;
              if (status === 'failed') started = undefined;
              return status === 'completed';
            });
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
