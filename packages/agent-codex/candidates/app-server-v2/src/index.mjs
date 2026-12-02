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
          }),
          async detect(_input, context) {
            if (!context?.nativeRuntime?.openProcess) return unavailable;
            const state = await context.nativeRuntime.inspect?.(context.signal);
            return state?.version ? { status: state.status, version: state.version } : { status: state?.status ?? 'unavailable' };
          },
          async openSession(input, context) {
            const runtime = context?.nativeRuntime;
            if (!runtime?.openProcess || sessions.has(input.sessionId)) {
              return { ok: false, code: 'failed', reason: 'Codex App Server transport unavailable' };
            }
            const expected = input.resume?.nativeSessionId;
            let rpc;
            try {
              context.signal.throwIfAborted();
              const process = await runtime.openProcess({ hostSessionId: input.sessionId, args: ['app-server'] }, context.signal);
              rpc = createAppServerRpc(process);
              await rpc.request('initialize', {
                clientInfo: { name: 'clowder-ai', title: 'Clowder AI', version: '1' },
                capabilities: {},
              });
              await rpc.notify('initialized');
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
              sessions.set(input.sessionId, { rpc, nativeId: id, model: input.model, effort: input.effort });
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
            const turn = { invocationId: input.invocationId };
            session.turn = turn;
            const received = [];
            let wake;
            let connectionClosed = false;
            const unsubscribe = session.rpc.subscribe((event) => {
              if (event === null) connectionClosed = true;
              else if (event.params?.threadId === session.nativeId) received.push(event);
              wake?.();
            });
            const onAbort = () => void requestStop(session, turn)?.catch(() => undefined);
            context.signal.addEventListener('abort', onAbort, { once: true });
            const streamed = new Set();
            try {
              context.signal.throwIfAborted();
              const model = Object.hasOwn(input, 'model') ? input.model : session.model;
              const effort = Object.hasOwn(input, 'effort') ? input.effort : session.effort;
              const result = await session.rpc.request('turn/start', {
                threadId: session.nativeId,
                input: [{ type: 'text', text: input.prompt, text_elements: [] }],
                ...(model ? { model } : {}),
                ...(effort ? { effort } : {}),
              });
              if (!nativeId(result?.turn?.id) || result.turn.status === 'failed')
                throw new Error('Codex App Server did not acknowledge the turn');
              turn.id = result.turn.id;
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
                if (event.method === 'turn/completed' && params.turn?.id === turn.id) {
                  const status = params.turn.status;
                  yield {
                    type: 'done',
                    outcome: status === 'completed' ? 'completed' : status === 'interrupted' ? 'cancelled' : 'failed',
                  };
                  return;
                }
                if (params.turnId !== turn.id || turn.cancelRequested) continue;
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
              yield failed;
            } finally {
              clearTimeout(turn.stopTimer);
              context.signal.removeEventListener('abort', onAbort);
              unsubscribe();
              session.turn = undefined;
            }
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
