import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import type { TasteProposalRecord } from '@clowder-ai/plugin-memory-contract/proposals';
import { type TasteVignetteApproval, tasteWriteDispatchSchema } from '@clowder-ai/plugin-memory-contract/taste';
import type { MemoryHostPorts } from '../host-port.js';
import type { openMemoryStorage } from '../open-memory-storage.js';
import { TasteMemoryLifecycle } from '../taste/TasteMemoryLifecycle.js';
import { TasteMemoryLifecycleStore } from '../taste/TasteMemoryLifecycleStore.js';
import { isTastePublicationIndeterminateError, TasteMemoryProjectionWriter } from '../taste/TasteMemoryProjectionWriter.js';
import { FileTasteRepository } from '../taste/TasteRepository.js';
import { importTasteTakeawayCandidates } from '../taste/TasteTakeawayCandidateImporter.js';
import { sourcePathFromTasteAnchor, tasteDocumentAnchor, tasteMemoryId, validTasteSourcePath } from '../taste/taste-memory-identity.js';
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
  const publishVignette = async (input: TasteVignetteApproval) => {
    const result = await writeVignette(input);
    if (input.privacy === 'public') options.onPublished?.();
    return result;
  };
  return {
    async writeProposal(proposal: TasteProposalRecord) {
      if (!proposal.correctionTarget) {
        const { id, catId, scene, quote, tags, takeaway, dimension, privacy, createdAt, decisionDigest, legacyPublicationRecovery } = proposal;
        const result = await publishVignette({
          id, catId, scene, quote, tags, takeaway, dimension, privacy, createdAt, decisionDigest, legacyPublicationRecovery,
        });
        return { status: 'written' as const, ...result };
      }
      const target = proposal.correctionTarget;
      const sourcePath = sourcePathFromTasteAnchor(target.sourceAnchor);
      if (!sourcePath) return { status: 'write_conflict' as const, error: 'not_available' };
      const requestId = 'taste-correction-' + createHash('sha256').update(proposal.id).digest('hex');
      const result = await lifecycle.apply(proposal.userId, tasteMemoryId(sourcePath), sourcePath, {
        action: 'correct', requestId, expectedRevision: target.expectedRevision, patch: target.suggestedPatch,
      });
      return 'error' in result ? { status: 'write_conflict' as const, error: result.error }
        : { status: 'written' as const, slug: posix.basename(sourcePath, '.md'), path: sourcePath };
    },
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
          return await publishVignette(request.input);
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
