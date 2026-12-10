const coordinate = value => typeof value === 'string' && /^[^\s\x00-\x1f]{1,256}$/u.test(value);

/** A complete native message replaces its own provisional text, never the entire reply. */
export function createNativeOutputProjector(signature) {
  const items = new Map();
  let hasText = false;
  return ({ turnId, itemId, text, phase, complete }) => {
    if (typeof text !== 'string') return;
    const native = coordinate(turnId) && coordinate(itemId) && !items.has(itemId);
    const key = native ? JSON.stringify([turnId, itemId]) : itemId;
    const previous = key ? items.get(key) : undefined;
    if (previous?.complete || (!text.trim() && (complete ? !previous : !text.length))) return;
    if (!native && complete && previous && !signature) return;
    const normalized = signature ? signature.read(text, complete) : { content: text };
    if (complete && !previous && !normalized.content) return;
    const content = normalized.content;
    const prefix = hasText && !previous;
    hasText ||= content.length > 0;
    items.set(key ?? Symbol(), { complete, text: complete ? content : (previous?.text ?? '') + content });
    if (!native && complete && previous) {
      if (previous.text === content) return;
      return { type: 'output', textMode: 'replace', text: [...items.values()].map(item => item.text).filter(Boolean).join('\n\n') };
    }
    return {
      type: 'output', text: (prefix ? '\n\n' : '') + content,
      ...(native ? { message: {
        nativeId: itemId,
        nativeTurnId: turnId,
        channel: phase === 'final_answer' ? 'final' : phase === 'commentary' ? 'commentary' : 'unknown',
        complete,
        textMode: complete ? 'replace' : 'append',
        ...(prefix ? { displayPrefixLength: 2 } : {}),
        ...(normalized.removedSuffix?.length <= 512 ? { removedSignatureSuffix: normalized.removedSuffix } : {}),
      } } : {}),
    };
  };
}
