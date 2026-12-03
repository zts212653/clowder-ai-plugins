import { createAppServerRpc } from './app-server-rpc.mjs';

const STOP_GRACE_MS = 5_000;
const nativeId = (value) => typeof value === 'string' && /^[^\s\x00-\x1f]{1,512}$/.test(value);
const unavailable = { status: 'unavailable' };
const failed = { type: 'done', outcome: 'failed', errorCode: 'codex_app_server_unavailable' };

function requestStop(session, turn) {
  turn.cancelRequested = true;
  turn.stopTimer ??= setTimeout(() => void session.rpc.close(true).catch(() => undefined), STOP_GRACE_MS);
  turn.stopTimer.unref?.();
  if (!turn.id) return;
  turn.interrupt ??= session.rpc.request('turn/interrupt', { threadId: session.nativeId, turnId: turn.id });
  return turn.interrupt;
}

function create() {
  return {
    start() {
      const sessions = new Map();
      return {
        actions: {
          describe: () => ({
            title: 'Codex App Server',
            applies: { prompt: 'live', tools: 'restart', model: 'live', options: 'live' },
            input: { steer: true, readReceipt: true },
          }),
          async detect(_input, context) {
            const state = await context?.nativeRuntime?.inspect?.(context.signal);
            if (!state) return unavailable;
            return state.version ? { status: state.status, version: state.version } : { status: state.status };
          },
          async openSession(input, context) {
            const runtime = context?.nativeRuntime;
            if (!runtime?.openProcess || sessions.has(input.sessionId)) {
              return { ok: false, code: 'failed', reason: 'Codex App Server transport unavailable' };
            }
            const expected = input.resume?.nativeSessionId;
            const roleInstructions = expected && input.instructions?.trim() ? input.instructions : undefined;
            let rpc;
            try {
              context.signal.throwIfAborted();
              const process = await runtime.openProcess({ hostSessionId: input.sessionId, args: ['app-server'] }, context.signal);
              rpc = createAppServerRpc(process);
              const initialized = await rpc.request('initialize', {
                clientInfo: { name: 'clowder-ai', title: 'Clowder AI', version: '1' },
                capabilities: roleInstructions ? { experimentalApi: true } : {},
              });
              if (roleInstructions && !/^clowder-ai\/0\.173\.0 /u.test(initialized?.userAgent)) {
                await rpc.close().catch(() => undefined);
                return { ok: false, code: 'failed', reason: 'Codex role-aware resume requires App Server 0.173.0' };
              }
              await rpc.notify('initialized');
              const inspected = await rpc.request('config/read', { cwd: input.cwd, includeLayers: false }).catch(() => undefined);
              context.signal.throwIfAborted();
              const mcpServers = inspected?.config?.mcp_servers;
              const mcpCount = mcpServers !== null && typeof mcpServers === 'object' && !Array.isArray(mcpServers)
                ? Object.keys(mcpServers).length
                : undefined;
              if (mcpCount !== 0) {
                await rpc.close().catch(() => undefined);
                return {
                  ok: false,
                  code: 'failed',
                  reason: mcpCount === undefined
                    ? 'Codex App Server could not verify an empty MCP configuration'
                    : 'Codex App Server MCP configuration is not empty',
                };
              }
              const result = await rpc.request(expected ? 'thread/resume' : 'thread/start', {
                ...(expected ? { threadId: expected, excludeTurns: true } : {}),
                ...(input.cwd ? { cwd: input.cwd } : {}),
                ...(input.instructions ? { developerInstructions: input.instructions } : {}),
                sandbox: 'read-only',
                approvalPolicy: 'never',
              });
              const id = result?.thread?.id;
              if (!nativeId(id) || (expected && id !== expected)) throw new Error('Codex native thread unavailable');
              context.signal.throwIfAborted();
              sessions.set(input.sessionId, {
                rpc, nativeId: id, model: input.model, effort: input.effort,
                resumedRole: roleInstructions && {
                  instructions: roleInstructions, model: result.model, effort: result.reasoningEffort,
                },
              });
              return { ok: true, binding: { state: 'bound', nativeSessionId: id } };
            } catch {
              await rpc?.close().catch(() => undefined);
              return expected
                ? { ok: false, code: 'resume_unavailable', reason: 'Codex native thread unavailable' }
                : { ok: false, code: 'failed', reason: 'Codex App Server transport unavailable' };
            }
          },
          async *startTurn(input, context) {
            const session = sessions.get(input.sessionId);
            if (!session || session.turn) {
              yield failed;
              return;
            }
            const turn = { invocationId: input.invocationId, inputDeliveries: new Map() };
            session.turn = turn;
            const received = [];
            let wake;
            let connectionClosed = false;
            const matchesCompletion = (event) =>
              turn.id && event.method === 'turn/completed' && event.params.turn?.id === turn.id;
            const unsubscribe = session.rpc.subscribe((event) => {
              if (event === null) {
                connectionClosed = true;
                turn.ended = true;
              } else if (event.params?.threadId === session.nativeId) {
                if (matchesCompletion(event)) turn.ended = true;
                received.push(event);
              }
              wake?.();
            });
            const onAbort = () => void requestStop(session, turn)?.catch(() => undefined);
            context.signal.addEventListener('abort', onAbort, { once: true });
            const streamed = new Set();
            try {
              context.signal.throwIfAborted();
              const model = Object.hasOwn(input, 'model') ? input.model : session.model;
              const effort = Object.hasOwn(input, 'effort') ? input.effort : session.effort;
              const role = session.resumedRole;
              const resolvedModel = model || role?.model;
              if (role && !resolvedModel) throw new Error('Codex resumed thread did not provide an effective model');
              // Cold replay omits the thread-level override from the first model request.
              const result = await session.rpc.request('turn/start', {
                threadId: session.nativeId,
                input: [{ type: 'text', text: input.prompt, text_elements: [] }],
                ...(role ? {
                  collaborationMode: {
                    mode: 'default',
                    settings: {
                      model: resolvedModel,
                      reasoning_effort: effort || role.effort || null,
                      developer_instructions: role.instructions,
                    },
                  },
                } : { ...(model ? { model } : {}), ...(effort ? { effort } : {}) }),
              });
              if (!nativeId(result?.turn?.id) || result.turn.status === 'failed')
                throw new Error('Codex App Server did not acknowledge the turn');
              turn.id = result.turn.id;
              turn.ended ||= received.some(matchesCompletion);
              if (turn.cancelRequested) void requestStop(session, turn)?.catch(() => undefined);
              else if (!session.bindingEmitted) {
                session.bindingEmitted = true;
                yield { type: 'native_bound', nativeSessionId: session.nativeId };
              }

              while (received.length || !connectionClosed) {
                const event = received.shift();
                if (!event) {
                  await new Promise((resolve) => { wake = resolve; });
                  wake = undefined;
                  continue;
                }
                const params = event.params;
                if (matchesCompletion(event)) {
                  const status = params.turn.status;
                  yield {
                    type: 'done',
                    outcome: status === 'completed' ? 'completed' : status === 'interrupted' ? 'cancelled' : 'failed',
                  };
                  return;
                }
                if (params.turnId !== turn.id) continue;
                const delivery = event.method === 'item/completed' && params.item?.type === 'userMessage'
                  ? turn.inputDeliveries.get(params.item.clientId)
                  : undefined;
                if (delivery && !delivery.read) {
                  delivery.read = true;
                  yield { type: 'input_read', deliveryId: params.item.clientId };
                  continue;
                }
                if (turn.cancelRequested) continue;
                if (event.method === 'item/agentMessage/delta' && typeof params.delta === 'string') {
                  streamed.add(params.itemId);
                  yield { type: 'output', text: params.delta };
                } else if (
                  event.method === 'item/completed' && params.item?.type === 'agentMessage' &&
                  !streamed.has(params.item.id) && typeof params.item.text === 'string'
                ) {
                  yield { type: 'output', text: params.item.text };
                }
              }
              yield failed;
            } catch {
              turn.ended = true;
              yield failed;
            } finally {
              clearTimeout(turn.stopTimer);
              context.signal.removeEventListener('abort', onAbort);
              unsubscribe();
              session.turn = undefined;
            }
          },
          async input({ sessionId, invocationId, deliveryId, text, images }) {
            const session = sessions.get(sessionId);
            const turn = session?.turn;
            if (!turn?.id || turn.invocationId !== invocationId || turn.ended || turn.cancelRequested)
              return { status: 'turn_ended' };

            const hasText = text.trim().length > 0;
            const imagePaths = (images ?? []).filter((path) => path.length > 0);
            if (!hasText && imagePaths.length === 0) return { status: 'rejected', reason: 'invalid_input' };
            const input = [
              ...(hasText ? [{ type: 'text', text }] : []),
              ...imagePaths.map((path) => ({ type: 'localImage', path })),
            ];
            const content = JSON.stringify(input);
            const previous = turn.inputDeliveries.get(deliveryId);
            if (previous)
              return previous.content === content ? previous.result : { status: 'rejected', reason: 'invalid_input' };

            const result = session.rpc.request('turn/steer', {
              threadId: session.nativeId,
              expectedTurnId: turn.id,
              clientUserMessageId: deliveryId,
              input,
            }).then(
              (reply) => ({ status: reply?.turnId === turn.id ? 'accepted' : 'unknown' }),
              // A lost response does not prove the turn did not receive the input.
              () => ({ status: 'unknown' }),
            );
            turn.inputDeliveries.set(deliveryId, { content, result, read: false });
            return result;
          },
          async cancel({ sessionId, invocationId }) {
            const session = sessions.get(sessionId);
            const turn = session?.turn;
            if (!turn || turn.invocationId !== invocationId) return { ok: false, code: 'turn_ended' };
            try {
              await requestStop(session, turn);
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
