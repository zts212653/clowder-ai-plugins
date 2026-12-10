import { createHash } from 'node:crypto';

const imageTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml']);
const maxEncodedImage = 5 * 1024 * 1024;

export function toolOutputFacts({ server, tool, result, error, status }, interactive) {
  const content = Array.isArray(result?.content) ? result.content : [];
  const text = content.flatMap(part => part?.type === 'text' && typeof part.text === 'string' ? [part.text] : []);
  const failed = ['failed', 'error'].includes(status) || result?.isError === true;
  const failure = typeof result?.Err === 'string' ? result.Err : typeof error?.message === 'string'
    ? error.message : failed && text.length === 1 ? text[0] : undefined;
  if ((failed || typeof result?.Err === 'string') &&
      server === 'codex_apps' && /^github(?:[._/]|$)/iu.test(tool) && failure?.trim() === 'user rejected MCP tool call') {
    return interactive
      ? { errorCode: 'user_rejected', output: '[user_rejected] The interactive user rejected the GitHub App tool call.' }
      : { errorCode: 'confirmation_unavailable',
          output: '[confirmation_unavailable] GitHub App confirmation is unavailable in this invocation. Use the canonical gh CLI under merge-gate when the write is already authorized; otherwise report the exact missing authority.' };
  }
  return { output: text.join('\n') || failure || '' };
}

export function nativeMcpGallery(item, name, invocationId) {
  const parts = Array.isArray(item.result?.content) ? item.result.content : [];
  const images = parts.flatMap(part =>
    part?.type === 'image' && imageTypes.has(part.mimeType) && typeof part.data === 'string' && part.data.length <= maxEncodedImage
      ? [{ url: `data:${part.mimeType};base64,${part.data}`, alt: 'MCP tool output image' }] : []);
  if (!images.length) return;
  const id = createHash('sha256').update(JSON.stringify([invocationId, item.id])).digest('hex');
  return { type: 'rich_block', block: { id: `mcp-img-${id}`, kind: 'media_gallery', v: 1, title: name, items: images } };
}
