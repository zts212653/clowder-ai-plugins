import { curationDocumentEmbeddingSchema } from '@clowder-ai/plugin-memory-contract/curation';
import { captureVectorSource } from '@clowder-ai/plugin-memory-contract/vector-source';
import { commitIndexVectors } from '@clowder-ai/plugin-memory-contract/vector-writes';
import { loadMemoryVectorExtension, type openMemoryStorage } from '../open-memory-storage.js';
import type { CurationEffects } from './history-source.js';

export async function reEmbedCurationDocument(
  storage: Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'runWrite'>,
  source: Pick<CurationEffects, 'encodeCurationDocument' | 'isCurationEmbeddingCurrent'>,
  input: { anchor: string; text: string },
  signal?: AbortSignal,
): Promise<boolean> {
  const { anchor, text } = input;
  const snapshot = captureVectorSource(storage.db, 'documents', anchor);
  if (!snapshot || snapshot.text !== text) return false;
  signal?.throwIfAborted();
  const encoded = curationDocumentEmbeddingSchema.nullable().parse(await source.encodeCurationDocument(input));
  if (!encoded) return false;
  return storage.runWrite(async () => {
    signal?.throwIfAborted();
    if (!(await source.isCurationEmbeddingCurrent({ anchor, bindingId: encoded.bindingId }))) return false;
    signal?.throwIfAborted();
    if (!loadMemoryVectorExtension(storage.db)) return false;
    const { text: _text, ...stamp } = snapshot;
    const [applied] = commitIndexVectors(storage.db, {
      model: encoded.model,
      vectors: [{ ...stamp, vector: encoded.vector }],
    });
    return applied === true;
  });
}
