export async function nativeCompaction({ sessionId }, { nativeRuntime, signal }) {
  if (!nativeRuntime?.executeControl || typeof sessionId !== 'string' || !sessionId)
    throw new Error('authoritative_compaction_scope_unavailable');

  const terminalByTurn = new Map();
  let compaction;
  let settled;
  await nativeRuntime.executeControl(signal, (event) => {
    if (settled) return true;
    if (event?.threadId !== sessionId || typeof event.turnId !== 'string' || !event.turnId) return false;
    if (event.kind === 'compaction' && typeof event.itemId === 'string' && event.itemId)
      compaction = event;
    if (event.kind === 'settled' && typeof event.status === 'string' && event.status)
      terminalByTurn.set(event.turnId, event.status);
    settled = compaction && terminalByTurn.get(compaction.turnId);
    return Boolean(settled);
  });
  if (!settled) throw new Error('authoritative_compaction_observation_missing');
  if (settled !== 'completed') throw new Error(`authoritative_compaction_turn_failed:${settled}`);
  const key = `${sessionId}:${compaction.turnId}:${compaction.itemId}`;
  return {
    eventId: `context-compaction:codex:app_server:${key}`,
    runtimeSessionId: sessionId,
    evidenceRef: `codex_app_server_context_compaction:${key}`,
  };
}
