export async function nativeStatus({ sessionId }, { nativeRuntime, signal }) {
  if (!nativeRuntime?.executeControl || typeof sessionId !== 'string' || !sessionId)
    throw new Error('native_status_session_unavailable');
  const groups = await nativeRuntime.executeControl(signal);
  return {
    runtimeSessionId: sessionId,
    source: 'codex_app_server',
    observedAt: Date.now(),
    ...Object.fromEntries(Object.entries(groups).map(([group, evidence]) => [
      group,
      typeof evidence === 'string'
        ? { availability: 'unavailable', reason: evidence }
        : { availability: 'available', ...evidence },
    ])),
  };
}

export async function nativeFork({ sessionId }, { nativeRuntime, signal }) {
  if (!nativeRuntime?.executeControl || typeof sessionId !== 'string' || !sessionId)
    throw new Error('authoritative_native_fork_scope_unavailable');
  const forkedRuntimeSessionId = await nativeRuntime.executeControl(signal);
  if (typeof forkedRuntimeSessionId !== 'string' || !forkedRuntimeSessionId)
    throw new Error('authoritative_native_fork_response_invalid');
  return {
    sourceRuntimeSessionId: sessionId,
    forkedRuntimeSessionId,
    source: 'codex_app_server',
    observedAt: Date.now(),
  };
}
