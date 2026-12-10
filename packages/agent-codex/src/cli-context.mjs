function row(line) {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

/** The Host supplies only a pinned append on this run's authorized session file. */
export function readCliContext({ header, appended, startedAt, completedAt }, sessionId, prompt, nativeTurnId) {
  const session = row(header);
  if (session?.type !== 'session_meta' || session.payload?.id !== sessionId) return;
  let turnId;
  let closed = false;
  let acceptedPrompt = false;
  let usage;
  for (const line of appended.split('\n')) {
    if (!line) continue;
    const event = row(line);
    const time = typeof event?.timestamp === 'string' ? Date.parse(event.timestamp) : NaN;
    if (!(time >= startedAt && time <= completedAt)) continue;
    const payload = event.payload;
    if (!payload || typeof payload !== 'object') continue;
    const id = typeof payload.turn_id === 'string' ? payload.turn_id : undefined;
    if (event.type === 'turn_context' || (event.type === 'event_msg' && payload.type === 'task_started')) {
      if (!id || closed || (turnId && turnId !== id) || (nativeTurnId && nativeTurnId !== id)) return;
      turnId = id;
    }
    if (event.type !== 'event_msg') continue;
    if (payload.type === 'turn_aborted' || payload.type === 'task_aborted') return;
    if (payload.type === 'user_message') {
      if (closed || acceptedPrompt || payload.message !== prompt) return;
      acceptedPrompt = true;
    }
    if (payload.type === 'task_complete') {
      if (!turnId || closed || (id && id !== turnId)) return;
      closed = true;
    }
    if (payload.type !== 'token_count') continue;
    if (!turnId || closed || (id && id !== turnId)) return;
    const contextWindowSize = payload.info?.model_context_window;
    const contextUsedTokens = payload.info?.last_token_usage?.input_tokens;
    if (Number.isSafeInteger(contextWindowSize) && contextWindowSize > 0 &&
        Number.isSafeInteger(contextUsedTokens) && contextUsedTokens >= 0)
      usage = { contextWindowSize, contextUsedTokens };
  }
  if (closed && (nativeTurnId || acceptedPrompt)) return usage;
}
