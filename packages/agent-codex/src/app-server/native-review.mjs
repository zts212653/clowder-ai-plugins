export async function nativeReview({ sessionId }, { nativeRuntime, signal }) {
  if (!nativeRuntime?.executeControl || typeof sessionId !== 'string' || !sessionId)
    throw new Error('authoritative_native_review_scope_unavailable');

  let binding;
  let terminal;
  const items = [];
  await nativeRuntime.executeControl(signal, (event) => {
    if (event.kind === 'accepted' && !binding) {
      binding = { runtimeSessionId: sessionId, reviewThreadId: event.reviewThreadId, turnId: event.turnId };
      items.push(...event.items);
    } else if (event.kind === 'item' && binding && !terminal) {
      items.push(event.item);
    } else if (event.kind === 'settled' && binding && !terminal) {
      const summary = items.findLast(({ kind }) => kind === 'mode_exited' || kind === 'message')?.text;
      const status = event.status === 'completed' ? 'completed' : 'failed';
      const errorCode = event.status === 'interrupted' ? 'provider_review_interrupted'
        : event.hasError ? 'provider_review_failed' : 'unknown_failure';
      terminal = {
        status,
        ...binding,
        items: [...items],
        result: { status, ...(summary ? { summary } : {}), ...(status === 'failed' ? { errorCode } : {}) },
      };
      return terminal;
    } else {
      throw new Error('authoritative_native_review_response_invalid');
    }
    return { status: 'running', ...binding, items: [...items] };
  });
  if (!terminal) throw new Error('authoritative_native_review_response_invalid');
  return terminal;
}
