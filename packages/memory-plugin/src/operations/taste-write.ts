import { tasteWriteDispatchSchema } from '@clowder-ai/plugin-memory-contract/taste';
import type { MemoryHostPorts } from '../host-port.js';
import type { openMemoryStorage } from '../open-memory-storage.js';
import { TasteMemoryLifecycle } from '../taste/TasteMemoryLifecycle.js';
import { TasteMemoryLifecycleStore } from '../taste/TasteMemoryLifecycleStore.js';
import { isTastePublicationIndeterminateError, TasteMemoryProjectionWriter } from '../taste/TasteMemoryProjectionWriter.js';
import { FileTasteRepository } from '../taste/TasteRepository.js';
import { importTasteTakeawayCandidates } from '../taste/TasteTakeawayCandidateImporter.js';
import { tasteDocumentAnchor, tasteMemoryId, validTasteSourcePath } from '../taste/taste-memory-identity.js';
import { createVignetteWriter } from '../taste/writeVignette.js';
import { maintainIndexDocuments } from './index-documents.js';

export function createTasteWriteDispatch(
  storage: Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'runWrite'>,
  projectRoot: string,
  source: MemoryHostPorts['memorySource'],
  options: { publisherName?: string; onPublished?: () => void } = {},
) {
  const repository = new FileTasteRepository(projectRoot);
  const store = new TasteMemoryLifecycleStore(storage.db);
  const publicationOptions = { authorName: options.publisherName, beforePush: () => source.assertCurrent() };
  const writeVignette = createVignetteWriter(repository, publicationOptions);
  const lifecycle = new TasteMemoryLifecycle({
    storage,
    store,
    writer: new TasteMemoryProjectionWriter(repository, { publicationOptions }),
    invalidateDerived: async ({ sourcePath }) => {
      await storage.runWrite(() => {
        const anchor = tasteDocumentAnchor(sourcePath);
        if (storage.db.prepare('SELECT 1 FROM evidence_docs WHERE anchor = ?').get(anchor)) {
          maintainIndexDocuments(storage.db, { kind: 'remove', anchors: [anchor] });
        }
      });
      if (sourcePath.startsWith('docs/')) options.onPublished?.();
    },
  });
  return {
    importCandidates: (ownerUserId: string) =>
      importTasteTakeawayCandidates({ ownerUserId, repository, lifecycleStore: store, storage }),
    dispatch: async (value: unknown) => {
      const request = tasteWriteDispatchSchema.parse(value);
      const { userId, viewer, privateOwnerAccess } = await source.caller();
      if (viewer.type !== 'user') throw new Error('taste_owner_scope_required');
      await source.assertCurrent();
      if (request.operation === 'taste.approve_vignette') {
        if (request.input.privacy === 'public' && !request.input.decisionDigest) {
          return { error: 'write_failed' };
        }
        try {
          const result = await writeVignette(request.input);
          if (request.input.privacy === 'public') options.onPublished?.();
          return result;
        } catch (error) {
          if (isTastePublicationIndeterminateError(error)) throw error;
          return { error: 'write_failed' };
        }
      }
      const { sourcePath, memoryId, command } = request.input;
      const sourceAllowed = validTasteSourcePath(sourcePath) && tasteMemoryId(sourcePath) === memoryId &&
        (sourcePath.startsWith('docs/') || privateOwnerAccess);
      if (request.operation === 'taste.recover') {
        return sourceAllowed ? lifecycle.recover(userId, memoryId, sourcePath, command) : null;
      }
      if (!sourceAllowed) return { status: 'rejected', error: 'not_available' };
      return lifecycle.apply(userId, memoryId, sourcePath, command);
    },
  };
}
