import { projectAcpTools } from './acp-tool-events.mjs';
import { createDshStdioAcp, dshOpenFailure } from './stdio-acp.mjs';
import { configureNativePreferences } from './native-preferences.mjs';

const unavailable = {
  status: 'unavailable',
  reason: 'native_acp_runtime_unavailable',
};
const unsupported = { status: 'unsupported' };

// Provider model IDs are opaque. Display only plain names supplied by the client.
function modelName(value) {
  return typeof value === 'string' && value.trim() && !/^[{\[]/.test(value.trimStart()) ? value : undefined;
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
          return { hostBacked: true, nativeId: result.nativeSessionId, instructions };
        }
        const prepared = await runtime.prepare({ hostSessionId: sessionId, resumeNativeSessionId, instructions }, signal);
        const child = await runtime.openProcess({ hostSessionId: sessionId, args: [] }, signal);
        const acp = createDshStdioAcp(child, prepared);
        try {
          const nativeId = await acp.open(resumeNativeSessionId, signal);
          return { acp, nativeId, instructions };
        } catch (error) {
          await acp.release().catch(() => {});
          signal.throwIfAborted();
          return dshOpenFailure(resumeNativeSessionId, error);
        }
      }
      return {
        actions: {
          describe: () => ({
            protocolVersion: 1,
            label: 'DeepSeek Harness',
            capabilities: {
              resume: { status: 'supported', data: { mode: 'native' } },
              tools: { status: 'unknown', reason: 'host_launch_policy' },
              login: unsupported,
              input: unsupported,
              inspectInput: unsupported,
              compact: unsupported,
              modelCatalog: { status: 'supported', data: { source: 'client' } },
              quota: unsupported,
            },
          }),
          modelCatalog({ providers, provider, model, savedModel }) {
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
              ...(!models.length ? { message: 'dsh_setup_credential_missing' } : {}),
            };
          },
          async detect(_input, context) {
            const state =
              (await context?.nativeRuntime?.inspect?.(context.signal)) ??
              unavailable;
            return {
              candidates: [{ id: 'dsh', label: 'DeepSeek Harness', state }],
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
                (session.hostBacked ? !runtime?.acp : !runtime?.authorizeTurn))
              throw new Error('DeepSeek Harness session unavailable');
            let acp = session.hostBacked ? runtime.acp : session.acp;
            const { nativeId, instructions } = session;
            const controller = new AbortController();
            const signal = AbortSignal.any([context.signal, controller.signal]);
            turns.set(input.sessionId, {
              invocationId: input.invocationId,
              controller,
            });
            let hasOutput = false;
            let messageUsage;
            const tools = new Map();
            try {
              if (!session.hostBacked && acp.needsReopen) {
                await acp.release();
                const reopened = await openNative(context.nativeRuntime, input.sessionId, nativeId, instructions, signal);
                if (!reopened.acp) throw new Error(reopened.reason ?? 'DeepSeek Harness native session cannot be resumed');
                sessions.set(input.sessionId, reopened);
                acp = reopened.acp;
              }
              if (input.preferences !== undefined)
                await configureNativePreferences(acp, input.sessionId, nativeId, input.preferences, dataPath, signal);
              if (!session.hostBacked) {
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
                if (frame.kind === 'terminal') {
                  const errorCode = signal.aborted ? undefined : frame.errorCode;
                  if (errorCode) yield {
                    type: 'error',
                    code: errorCode,
                    message: 'DeepSeek Harness ACP request rejected',
                    disposition: 'terminal',
                  };
                  const completed =
                    frame.finalResponse &&
                    frame.stopReason === 'end_turn' &&
                    hasOutput;
                  yield {
                    type: 'done',
                    outcome:
                      signal.aborted || frame.stopReason === 'cancelled'
                        ? 'cancelled'
                        : completed
                          ? 'completed'
                          : 'failed',
                    ...(errorCode ? { errorCode } : {}),
                    ...(messageUsage ? { messageUsage } : {}),
                  };
                  return;
                }
                if (frame.update.sessionId !== nativeId)
                  throw new Error('Unexpected DeepSeek Harness native session');
                if (signal.aborted) continue;
                const update = frame.update.update;
                const { sessionUpdate, content, used, size } = update;
                yield* projectAcpTools(update, tools);
                if (sessionUpdate === 'usage_update') {
                  messageUsage = {
                    ...(Number.isSafeInteger(used) && used >= 0
                      ? { contextUsedTokens: used, lastTurnInputTokens: used }
                      : {}),
                    ...(Number.isSafeInteger(size) && size > 0
                      ? { contextWindowSize: size }
                      : {}),
                  };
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
              yield {
                type: 'done',
                outcome: signal.aborted ? 'cancelled' : 'failed',
              };
            } catch (error) {
              if (!signal.aborted) throw error;
              yield { type: 'done', outcome: 'cancelled' };
            } finally {
              turns.delete(input.sessionId);
            }
          },
          async cancel(input, context) {
            const turn = turns.get(input.sessionId);
            const session = sessions.get(input.sessionId);
            const acp = session?.hostBacked ? context?.nativeRuntime?.acp : session?.acp;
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
          const release = Promise.allSettled([...sessions.values()].map(({ acp }) => acp.release()));
          sessions.clear();
          await release;
        },
      };
    },
  };
}

export default { create };
