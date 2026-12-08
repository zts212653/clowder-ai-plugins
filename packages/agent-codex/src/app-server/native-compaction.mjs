import { restoreControlThread } from './control-thread.mjs';

export async function nativeCompaction({ sessionId }, { nativeRuntime, signal }) {
  if (!nativeRuntime?.withControlConnection || !sessionId)
    throw new Error('authoritative_compaction_scope_unavailable');
  let onNotification;
  try {
    return await nativeRuntime.withControlConnection(signal, async (connection) => {
      await restoreControlThread(connection, sessionId);
      const terminal = Promise.withResolvers();
      const items = new Map();
      const settled = new Map();
      onNotification = ({ method, params }) => {
        if (params?.threadId !== sessionId) return;
        const turn = params.turn;
        let turnId;
        if (method === 'item/started' || method === 'item/completed') {
          const item = params.item;
          turnId = params.turnId;
          if (item?.type !== 'contextCompaction' || typeof item.id !== 'string' || !item.id || item.id.length > 160)
            return;
          if (typeof turnId === 'string' && turnId && turnId.length <= 160) items.set(turnId, item.id);
        } else if (method === 'turn/completed') {
          turnId = turn?.id;
          if (typeof turnId === 'string' && turnId && turnId.length <= 160 &&
              typeof turn.status === 'string' && turn.status && turn.status.length <= 40)
            settled.set(turnId, turn.status);
        }
        if (items.has(turnId) && settled.has(turnId)) terminal.resolve({ turnId, itemId: items.get(turnId), status: settled.get(turnId) });
      };
      const [, { turnId, itemId, status }] = await Promise.all([
        connection.request('thread/compact/start', { threadId: sessionId }),
        terminal.promise,
      ]);
      if (status !== 'completed') throw new Error(`authoritative_compaction_turn_failed:${status}`);
      const key = `${sessionId}:${turnId}:${itemId}`;
      return {
        eventId: `context-compaction:codex:app_server:${key}`,
        runtimeSessionId: sessionId,
        evidenceRef: `codex_app_server_context_compaction:${key}`,
      };
    }, (event) => onNotification?.(event));
  } catch (error) {
    if (error.name === 'TimeoutError' || error.message === 'authoritative_native_rpc_timeout')
      throw new Error('authoritative_compaction_observation_timeout');
    if (error.message === 'authoritative_native_rpc_rejoin_mismatch')
      throw new Error('authoritative_compaction_rejoin_mismatch');
    if (error.message === 'authoritative_native_rpc_stream_closed')
      throw new Error('authoritative_compaction_stream_closed');
    throw error;
  }
}
