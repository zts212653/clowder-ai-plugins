import { addAbortListener } from 'node:events';
import { readNdjson } from '../../acp-runtime-utils/src/ndjson.mjs';
import { projectAcpSplitToolUpdates } from '../../acp-runtime-utils/src/tool-events.mjs';
import { isAcpTokenCount, projectAcpContextUsage } from '../../acp-runtime-utils/src/usage.mjs';
import { discoveryActions } from './discovery.mjs';

const portMissing = { status: 'unavailable', reason: 'native_runtime_port_unavailable' };
const carrierMetadata = {
  defaultCarrier: 'acp',
  supportedCarriers: ['acp', 'cli'],
  supportsNativeTool: { acp: true, cli: true },
};

async function* processFrames(child, signal) {
  let closing;
  const terminate = () => (closing ??= child.terminate());
  const cancel = addAbortListener(signal, () => void terminate().catch(() => {}));
  const stderr = (async () => {
    for await (const _chunk of child.stderr) {
    }
  })();
  const exit = Array.fromAsync(child.exit);
  void stderr.catch(() => {});
  void exit.catch(() => {});
  let terminal;
  try {
    for await (const record of readNdjson(child.stdout)) {
      signal.throwIfAborted();
      if (record.event === 'acp_frame' && record.frame.kind === 'terminal') terminal = record;
      else yield record;
    }
    const [result] = await exit;
    await stderr;
    signal.throwIfAborted();
    if (result?.code !== 0 || result.signal !== null) throw new Error('OpenCode ACP native exit is unconfirmed');
    await terminate();
    if (terminal) yield terminal;
  } finally {
    cancel[Symbol.dispose]();
    await terminate();
  }
}

async function* plannedFrames(runtime, input, session, signal) {
  const child = await runtime.openProcess({ hostSessionId: input.sessionId, planId: 'acp-turn' }, signal);
  for await (const record of processFrames(child, signal)) {
    if (record.event === 'failure') {
      yield { kind: 'terminal', stopReason: 'refusal', finalResponse: false, errorCode: record.code };
      return;
    }
    if (record.event === 'acp_bound') {
      const prior = session.nativeSessionId;
      if (prior && prior !== record.nativeSessionId) throw new Error('OpenCode ACP did not restore its exact session');
      session.nativeSessionId = record.nativeSessionId;
      await runtime.recordPreparedInput(
        {
          nativeInstructions: record.nativeInstructions,
          ...(record.appendInstructions && { appendInstructions: record.appendInstructions }),
          declaredServerNames: record.declaredServerNames,
        },
        signal,
      );
      if (!prior) yield { kind: 'bound', nativeSessionId: record.nativeSessionId };
      if (record.sessionModel) yield { kind: 'session_model', model: record.sessionModel };
      await child.writeFrozenInput();
      await child.endInput();
    } else if (record.event === 'acp_frame') yield record.frame;
  }
}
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
            if (state.status === 'ready')
              return {
                ...state,
                ...carrierMetadata,
                onboardingEligible: state.requiresSetup !== true,
                ...(state.requiresSetup !== true && { requiresSetup: false }),
              };
            return {
              ...state,
              ...carrierMetadata,
              onboardingEligible: false,
              requiresSetup: true,
              setupTarget: 'inline',
              setupHint: '请安装 OpenCode CLI 并完成 opencode auth login，或在 opencode.json 中配置可用 provider 后重试。',
            };
          },
          async openSession(input, context) {
            const runtime = context?.nativeRuntime;
            if (!runtime?.openProcess) return { ok: false, code: 'failed', reason: portMissing.reason };
            const expected = input.resume?.nativeSessionId;
            if (!input.instructions.trim()) return { ok: false, code: 'failed', reason: 'OpenCode identity is empty' };
            if (expected) {
              const process = await runtime.openProcess(
                { hostSessionId: input.sessionId, planId: 'acp-check' },
                context.signal,
              );
              await process.endInput();
              const [record] = await Array.fromAsync(processFrames(process, context.signal));
              if (record?.event !== 'binding' || record.nativeSessionId !== expected)
                return { ok: false, code: 'resume_unavailable', reason: '原 OpenCode ACP 会话不可用，历史已保留。' };
            }
            sessions.set(input.sessionId, { nativeSessionId: expected });
            return {
              ok: true,
              binding: expected ? { state: 'bound', nativeSessionId: expected } : { state: 'pending_first_input' },
            };
          },
          async *startTurn(input, context) {
            const session = sessions.get(input.sessionId);
            const runtime = context?.nativeRuntime;
            if (!session || !runtime?.openProcess || turns.has(input.sessionId))
              throw new Error('OpenCode session unavailable');
            const controller = new AbortController();
            const signal = context.signal ? AbortSignal.any([context.signal, controller.signal]) : controller.signal;
            turns.set(input.sessionId, { invocationId: input.invocationId, controller });
            const startedCalls = new Set();
            const messageUsage = {};
            let seen = false;
            try {
              const stream = plannedFrames(runtime, input, session, signal);
              for await (const frame of stream) {
                if (frame.kind === 'bound') {
                  yield { type: 'native_bound', nativeSessionId: frame.nativeSessionId };
                  continue;
                }
                if (frame.kind === 'session_model') {
                  yield { type: 'status', detail: 'ACP session model: ' + frame.model };
                  continue;
                }
                if (frame.kind === 'terminal') {
                  if (frame.errorCode && !signal.aborted)
                    yield {
                      type: 'error',
                      code: frame.errorCode,
                      message:
                        frame.errorCode === 'image_input_unsupported'
                          ? 'OpenCode ACP 未声明图片输入能力。'
                          : 'OpenCode ACP 未完成本次调用。',
                      disposition: 'terminal',
                    };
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
                    ...(frame.errorCode && !canceled ? { errorCode: frame.errorCode } : {}),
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
                } else if (
                  update?.sessionUpdate === 'agent_message_chunk' &&
                  update.content?.type === 'text' &&
                  update.content.text
                ) {
                  seen = true;
                  yield { type: 'output', text: update.content.text };
                } else if (update) {
                  for (const event of projectAcpSplitToolUpdates(update, startedCalls)) {
                    seen ||= event.type === 'tool_call' || event.type === 'tool_result';
                    yield event;
                  }
                }
              }
            } catch (error) {
              if (!signal.aborted) throw error;
            } finally {
              turns.delete(input.sessionId);
            }
            yield { type: 'done', outcome: signal.aborted ? 'cancelled' : 'failed' };
          },
          async fork({ sessionId }, { nativeRuntime, signal }) {
            if (!nativeRuntime?.openProcess) throw new Error('OpenCode ACP fork unavailable');
            const child = await nativeRuntime.openProcess({ hostSessionId: sessionId, planId: 'acp-fork' }, signal);
            await child.endInput();
            const [result] = await Array.fromAsync(processFrames(child, signal));
            if (result?.event !== 'fork') throw new Error('OpenCode ACP fork unavailable');
            return { sourceRuntimeSessionId: sessionId, forkedRuntimeSessionId: result.nativeSessionId };
          },
          async compact({ sessionId }, { nativeRuntime, signal }) {
            if (!nativeRuntime?.openProcess || !nativeRuntime.publishCompaction)
              throw new Error('OpenCode ACP compaction is unavailable');
            const child = await nativeRuntime.openProcess({ hostSessionId: sessionId, planId: 'acp-compact' }, signal);
            await child.endInput();
            let observed;
            let completed = false;
            for await (const result of processFrames(child, signal)) {
              if (result.event === 'compaction') {
                observed = {
                  eventId: 'opencode_acp:' + sessionId + ':' + result.marker,
                  runtimeSessionId: sessionId,
                  evidenceRef: 'opencode/acp/' + sessionId + '/' + result.marker,
                };
                await nativeRuntime.publishCompaction(observed, signal);
              } else if (result.event === 'compacted') completed = true;
            }
            if (!completed || !observed) throw new Error('OpenCode ACP compaction did not complete');
            return observed;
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
