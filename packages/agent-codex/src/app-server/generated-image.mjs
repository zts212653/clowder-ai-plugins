import { createHash } from 'node:crypto';

const fileSegment = /^[A-Za-z0-9_-]{1,128}$/;
const limit = 10 * 1024 * 1024;

export function generatedImageObservation(item, nativeSessionId, turnId) {
  if (!fileSegment.test(nativeSessionId) || !item || item.type !== 'imageGeneration' ||
      item.status !== 'completed' || item.failure != null || typeof item.id !== 'string' ||
      !fileSegment.test(item.id) || typeof item.savedPath !== 'string' || !item.savedPath ||
      typeof item.result !== 'string' || !item.result || item.result.length > Math.ceil(limit / 3) * 4 ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(item.result)) return;
  const image = Buffer.from(item.result, 'base64');
  if (!image.length || image.length > limit) return;
  return {
    nativeSessionId,
    turnId,
    itemId: item.id,
    path: item.savedPath,
    digest: 'sha256:' + createHash('sha256').update(image).digest('hex'),
  };
}
