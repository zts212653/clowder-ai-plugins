import { projectAcpTools } from '../../acp-runtime-utils/src/tool-events.mjs';
import { isAcpTokenCount, projectAcpContextUsage } from '../../acp-runtime-utils/src/usage.mjs';
import declaration from '../agent-adapter-v2.json' with { type: 'json' };
import { createDshStdioAcp, dshOpenFailure } from './stdio-acp.mjs';
import { readDshCatalog } from './model-catalog.mjs';
import { configureNativePreferences } from './native-preferences.mjs';
import { dshTurnInput } from './turn-input.mjs';
import { openPlannedDsh } from './planned-acp.mjs';

const capabilities = { carriers: declaration.adapters[0].carriers };
const carrierMetadata = {
  defaultCarrier: 'acp',
  supportedCarriers: ['acp'],
  supportsNativeTool: { acp: true },
};

const unavailable = {
  status: 'unavailable',
  reason: 'native_acp_runtime_unavailable',
};
const promptUsageFields = {
  inputTokens: 'inputTokens',
  outputTokens: 'outputTokens',
  totalTokens: 'totalTokens',
  lastTurnInputTokens: 'lastTurnInputTokens',
  cacheReadTokens: 'cachedReadTokens',
  cacheCreationTokens: 'cachedWriteTokens',
};

// Provider model IDs are opaque. Display only plain names supplied by the client.
function modelName(value) {
  return typeof value === 'string' && value.trim() && !/^[{\[]/.test(value.trimStart()) ? value : undefined;
}

// Runtime evidence must be exactly what this native turn reported: plain, bounded, non-sentinel text.
function nativeRuntimeModel(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 512 &&
    !/[\s\u0000-\u001f\u007f-\u009f]/.test(value) && value.toLowerCase() !== 'unknown'
    ? value
    : undefined;
}

function create() {
  return {
    start({ dataPath } = {}) {
      const sessions = new Map();
      const turns = new Map();
      async function openNative(runtime, sessionId, resumeNativeSessionId, instructions, signal) {
        if (runtime.acp) {
          const result = await runtime.acp.open({ hostSessionId: sessionId, resumeNativeSessionId }, signal);
          if (!result.ok) return result;
          if (resumeNativeSessionId && result.nativeSessionId !== resumeNativeSessionId) {
            await runtime.acp.release(sessionId);
            return { ok: false, code: 'resume_unavailable' };
          }
          return {
            hostBacked: true, nativeId: result.nativeSessionId, instructions,
            fresh: resumeNativeSessionId === undefined, inputAvailable: result.inputAvailable === true,
          };
        }
        const prepared = await runtime.prepare({ hostSessionId: sessionId, resumeNativeSessionId, instructions }, signal);
        if (prepared.profileHome && prepared.carrier === 'acp') {
          const result = await openPlannedDsh(runtime, sessionId, 'saved-acp-open', signal);
          if (!result.nativeSessionId) return result;
          return {
            planned: true, nativeId: result.nativeSessionId, instructions,
            fresh: resumeNativeSessionId === undefined, inputAvailable: result.inputAvailable === true,
          };
        }
        const child = await runtime.openProcess({ hostSessionId: sessionId, args: [] }, signal);
        const acp = createDshStdioAcp(child, prepared);
        try {
          const nativeId = await acp.open(resumeNativeSessionId, signal);
          return { acp, nativeId, instructions, fresh: resumeNativeSessionId === undefined, inputAvailable: acp.inputAvailable };
        } catch (error) {
          await acp.release().catch(() => {});
          signal.throwIfAborted();
          return dshOpenFailure(resumeNativeSessionId, error);
        }
      }
      return {
        actions: {
          describe: () => ({
            title: 'DeepSeek Harness',
            input: { readReceipt: true, completionReceipt: true, inspect: true },
          }),
          listLocalSessions({ limit, sessionId }, { nativeRuntime, signal }) {
            if (nativeRuntime?.openProcess) return openPlannedDsh(nativeRuntime, sessionId, 'saved-acp-list', signal);
            if (!nativeRuntime?.localSessions?.list) throw new Error('DeepSeek Harness native history unavailable');
            return nativeRuntime.localSessions.list(limit, signal);
          },
          async inspectLocalSession({ sessionId }, { nativeRuntime, signal }) {
            if (nativeRuntime?.openProcess) return openPlannedDsh(nativeRuntime, sessionId, 'saved-acp-inspect', signal);
            if (!nativeRuntime?.localSessions?.inspect) throw new Error('DeepSeek Harness native history unavailable');
            return nativeRuntime.localSessions.inspect(sessionId, signal);
          },
          catalog(input, context) {
            if (!Array.isArray(input?.providers)) return readDshCatalog(input?.registeredAcp);
            const { providers, provider, model, savedModel, effort } = input;
            const models = providers.flatMap((source) =>
              source.models.map((item) => ({
                value: JSON.stringify([source.id, item.id]),
                label: [modelName(item.label) || modelName(item.id) || 'Model', modelName(source.id)].filter(Boolean).join(' · '),
              })),
            );
            let route = savedModel;
            if (typeof savedModel === 'string' && savedModel.trimStart().startsWith('[')) {
              try {
                route = JSON.parse(savedModel);
              } catch {
                route = undefined;
              }
            }
            const saved = Array.isArray(route) && route.length === 2 && route.every(modelName);
            const selected = models.find(
              (item) => item.value === JSON.stringify([provider, model]),
            );
            return {
              status: models.length ? 'configured' : 'unavailable',
              models,
              ...(saved
                ? {
                    selectedModel: typeof savedModel === 'string' ? savedModel : JSON.stringify(route),
                    selectedModelLabel: models.find((item) => item.value === JSON.stringify(route))?.label || route[1] + ' · ' + route[0],
                  }
                : {}),
              ...(selected
                ? {
                    defaultModel: selected.value,
                    defaultModelLabel: selected.label,
                    defaultModelSource: 'tool_config',
                  }
                : {}),
              ...(modelName(effort) && {
                defaultEffort: effort,
                defaultEffortLabel: effort,
                defaultEffortSource: 'tool_config',
              }),
              ...(!models.length ? { message: 'model_catalog_not_configured' } : {}),
            };
          },
          async detect(_input, context) {
            const state =
              (await context?.nativeRuntime?.inspect?.(context.signal)) ??
              unavailable;
            // The Host inspection already reports real install/run evidence. A mere
            // executable probe is not a reason to demand extra setup.
            if (state.status !== 'ready') {
              return {
                ...state,
                ...carrierMetadata,
                onboardingEligible: false,
                requiresSetup: true,
                setupTarget: 'inline',
                setupHint: '请确认 DeepSeek Harness Desktop 或 dsh CLI 已安装，并在本机完成登录后重试。',
              };
            }
            return {
              ...state,
              ...carrierMetadata,
              onboardingEligible: state.requiresSetup !== true,
              ...(state.requiresSetup !== true && { requiresSetup: false }),
              capabilities,
            };
          },
          async openSession(input, context) {
            const runtime = context?.nativeRuntime;
            if (!runtime?.acp && (!runtime?.openProcess || !runtime.prepare))
              return { ok: false, code: 'failed', reason: unavailable.reason };
            const body = input.instructions;
            if (!body.trim() || sessions.has(input.sessionId))
              return { ok: false, code: 'failed', reason: 'DeepSeek Harness session unavailable' };
            const resumeNativeSessionId = input.resume?.nativeSessionId;
            const session = await openNative(runtime, input.sessionId, resumeNativeSessionId, body, context.signal);
            if (!session.nativeId) return session;
            sessions.set(input.sessionId, session);
            return {
              ok: true,
              inputAvailable: session.inputAvailable,
              binding: {
                state: 'bound',
                nativeSessionId: session.nativeId,
              },
            };
          },
          async *startTurn(input, context) {
            const session = sessions.get(input.sessionId);
            const runtime = context?.nativeRuntime;
            if (!session || turns.has(input.sessionId) ||
                (session.planned ? !runtime?.openProcess : session.hostBacked ? !runtime?.acp : !runtime?.authorizeTurn))
              throw new Error('DeepSeek Harness session unavailable');
            let acp = session.hostBacked ? runtime.acp : session.acp;
            const { nativeId, instructions } = session;
            const controller = new AbortController();
            const signal = AbortSignal.any([context.signal, controller.signal]);
            const turnInput = dshTurnInput(input.initialDeliveryId);
            turns.set(input.sessionId, {
              invocationId: input.invocationId,
              controller,
              input: turnInput,
            });
            let hasOutput = false;
            let completionStarted = false;
            let reportedRuntimeModel;
            let windowUsage;
            const tools = new Map();
            try {
              if (session.planned) {
                const opened = await openPlannedDsh(runtime, input.sessionId, 'saved-acp-turn', signal);
                if (!opened.acp || opened.nativeSessionId !== nativeId) throw new Error(opened.reason ?? 'DeepSeek Harness native session cannot be resumed');
                acp = opened.acp;
                turns.get(input.sessionId).acp = acp;
              } else if (!session.hostBacked && acp.needsReopen) {
                await acp.release();
                const reopened = await openNative(context.nativeRuntime, input.sessionId, nativeId, instructions, signal);
                if (!reopened.acp) throw new Error(reopened.reason ?? 'DeepSeek Harness native session cannot be resumed');
                sessions.set(input.sessionId, reopened);
                acp = reopened.acp;
              }
              if (input.preferences !== undefined || (session.fresh && dataPath && acp.readConfiguration)) {
                reportedRuntimeModel = await configureNativePreferences(acp, input.sessionId, nativeId, input.preferences ?? {}, dataPath, signal, session.fresh);
                session.fresh = false;
              }
              if (!session.planned && !session.hostBacked) {
                const authorization = await runtime.authorizeTurn({
                  hostSessionId: input.sessionId, nativeSessionId: nativeId, prompt: input.prompt,
                }, signal);
                if (!authorization.ok) throw new Error('DeepSeek Harness turn not authorized');
              }
              const stream = await acp.prompt(
                { hostSessionId: input.sessionId, prompt: input.prompt },
                signal,
              );
              for await (const frame of stream) {
                if (frame.kind === 'dsh_turn') {
                  yield* turnInput.read(frame.event, nativeId);
                  continue;
                }
                if (frame.kind === 'terminal') {
                  completionStarted = true;
                  yield* turnInput.complete(acp, input.sessionId, signal);
                  const completed = frame.finalResponse && frame.stopReason === 'end_turn' && hasOutput;
                  // The final response can be durable while Desktop is still closing on Windows.
                  // A stalled close still has to be retired by the same Host Job before delivery.
                  if (session.planned)
                    await acp.release({ retireStalled: process.platform === 'win32' && completed });
                  const errorCode = signal.aborted ? undefined : frame.errorCode;
                  if (errorCode) yield {
                    type: 'error',
                    code: errorCode,
                    message: frame.errorMessage ?? 'DeepSeek Harness ACP request rejected',
                    disposition: 'terminal',
                  };
                  const promptUsage = Object.fromEntries(Object.entries(promptUsageFields).flatMap(([key, source]) => {
                    const value = frame.usage?.[source];
                    return isAcpTokenCount(value) ? [[key, value]] : [];
                  }));
                  const messageUsage = { ...windowUsage, ...promptUsage, ...turnInput.usage };
                  const runtimeModel = input.acceptsRuntimeModelEvidence === true
                    ? nativeRuntimeModel(reportedRuntimeModel)
                    : undefined;
                  yield {
                    type: 'done',
                    outcome:
                      signal.aborted || frame.stopReason === 'cancelled'
                        ? 'cancelled'
                        : completed
                          ? 'completed'
                          : 'failed',
                    ...(errorCode ? { errorCode } : {}),
                    ...(Object.keys(messageUsage).length ? { messageUsage } : {}),
                    ...(completed && !errorCode && !signal.aborted && runtimeModel !== undefined
                      ? { nativeTurnEvidence: { nativeSessionId: nativeId, runtimeModel } }
                      : {}),
                  };
                  return;
                }
                if (frame.update.sessionId !== nativeId)
                  throw new Error('Unexpected DeepSeek Harness native session');
                if (signal.aborted) continue;
                const update = frame.update.update;
                const { sessionUpdate, content } = update;
                yield* projectAcpTools(update, tools);
                if (sessionUpdate === 'usage_update') {
                  windowUsage = projectAcpContextUsage(update);
                }
                if (
                  sessionUpdate === 'agent_message_chunk' &&
                  content?.type === 'text' &&
                  content.text
                ) {
                  hasOutput = true;
                  yield { type: 'output', text: content.text };
                }
              }
              completionStarted = true;
              yield* turnInput.complete(acp, input.sessionId, signal);
              if (session.planned) await acp.release();
              yield {
                type: 'done',
                outcome: signal.aborted ? 'cancelled' : 'failed',
              };
            } catch (error) {
              // Native turn receipts can survive a lost or rejected prompt RPC.
              if (!completionStarted && acp) yield* turnInput.complete(acp, input.sessionId, signal);
              if (!signal.aborted) throw error;
              if (session.planned) await acp?.release();
              yield { type: 'done', outcome: 'cancelled' };
            } finally {
              turns.delete(input.sessionId);
              if (session.planned) await acp?.release();
            }
          },
          async input(input, context) {
            const turn = turns.get(input.sessionId);
            if (turn?.invocationId !== input.invocationId) return { status: 'turn_ended' };
            const session = sessions.get(input.sessionId);
            const acp = session.planned ? turn.acp : session.hostBacked ? context?.nativeRuntime?.acp : session.acp;
            return turn.input.input(input, session.inputAvailable ? acp : undefined, context.signal);
          },
          async inspectInput(input, context) {
            const turn = turns.get(input.sessionId);
            if (turn?.invocationId !== input.invocationId) return 'unknown';
            const session = sessions.get(input.sessionId);
            const acp = session.planned ? turn.acp : session.hostBacked ? context?.nativeRuntime?.acp : session.acp;
            return turn.input.inspect(input, session.inputAvailable ? acp : undefined, context.signal);
          },
          async cancel(input, context) {
            const turn = turns.get(input.sessionId);
            const session = sessions.get(input.sessionId);
            const acp = session?.planned ? turn?.acp : session?.hostBacked ? context?.nativeRuntime?.acp : session?.acp;
            if (!turn || !acp || turn.invocationId !== input.invocationId)
              return { ok: false, code: 'turn_ended' };
            if (!(await acp.cancel(input.sessionId)))
              return { ok: false, code: 'turn_ended' };
            turn.controller.abort();
            return { ok: true };
          },
          async release(input, context) {
            turns.get(input.sessionId)?.controller.abort();
            const session = sessions.get(input.sessionId);
            sessions.delete(input.sessionId);
            if (session?.hostBacked) await context?.nativeRuntime?.acp?.release(input.sessionId);
            else await session?.acp?.release();
            return { ok: true };
          },
        },
        async stop() {
          for (const turn of turns.values()) turn.controller.abort();
          turns.clear();
          const release = Promise.allSettled([...sessions.values()].map(({ acp }) => acp?.release()));
          sessions.clear();
          await release;
        },
      };
    },
  };
}

export default { create };
