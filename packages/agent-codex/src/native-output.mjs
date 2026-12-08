const coordinate = value => typeof value === 'string' && /^[^\s\x00-\x1f]{1,256}$/u.test(value);

/** A complete native message replaces its own provisional text, never the entire reply. */
export function createNativeOutputProjector() {
  const items = new Map();
  let hasText = false;
  return ({ turnId, itemId, text, phase, complete }) => {
    if (typeof text !== 'string') return;
    const native = coordinate(turnId) && coordinate(itemId) && !items.has(itemId);
    const key = native ? JSON.stringify([turnId, itemId]) : itemId;
    const previous = key ? items.get(key) : undefined;
    if (previous === 'complete' || (!text.trim() && (complete ? !previous : !text.length))) return;
    if (!native && complete && previous) return;
    if (key) items.set(key, complete ? 'complete' : 'streaming');
    const prefix = hasText && !previous;
    hasText ||= text.length > 0;
    return {
      type: 'output', text: (prefix ? '\n\n' : '') + text,
      ...(native ? { message: {
        nativeId: itemId,
        nativeTurnId: turnId,
        channel: phase === 'final_answer' ? 'final' : phase === 'commentary' ? 'commentary' : 'unknown',
        complete,
        textMode: complete ? 'replace' : 'append',
        ...(prefix ? { displayPrefixLength: 2 } : {}),
      } } : {}),
    };
  };
}
