/** Project authored text and only explicitly public narration from a Claude assistant frame. */
export function assistantTextEvent(frame, block, index, state) {
  const summary = block?.type === 'thinking' &&
    Array.isArray(frame.narration_block_indexes) && frame.narration_block_indexes.includes(index);
  const text = block?.type === 'text' ? block.text : summary ? block.thinking : undefined;
  if (typeof text !== 'string' || !text || (summary && !text.trim())) return;
  const id = typeof frame.message.id === 'string' ? frame.message.id : undefined;
  const separate = id && state.previousId && id !== state.previousId;
  state.previousId = id;
  return { type: summary ? 'provider_summary' : 'output', text: separate ? `\n\n${text}` : text };
}
