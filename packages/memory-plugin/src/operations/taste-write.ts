import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import type { TasteProposalRecord } from '@clowder-ai/plugin-memory-contract/proposals';
import { type TasteVignetteApproval, tasteWriteDispatchSchema } from '@clowder-ai/plugin-memory-contract/taste';
import type { MemoryHostPorts } from '../host-port.js';
import type { openMemoryStorage } from '../open-memory-storage.js';
import { readTasteMemoryById } from '../taste/taste-browse-reader.js';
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
  options: { publisherName?: string; onPublished?: () => void; privateRoot?: string } = {},
) {
  const repository = new FileTasteRepository(projectRoot, options.privateRoot);
  const store = new TasteMemoryLifecycleStore(storage.db);
  let pendingWrites = Promise.resolve();
  const serialize = <T>(work: () => Promise<T>) => {
    const result = pendingWrites.then(work);
    pendingWrites = result.then(() => undefined, () => undefined);
    return result;
  };
  const publicationOptions = (beforePush: () => Promise<void>) => ({ authorName: options.publisherName, beforePush });
  const createLifecycle = (beforePush = source.assertCurrent) => new TasteMemoryLifecycle({
    storage,
    store,
    writer: new TasteMemoryProjectionWriter(repository, {
      publicationOptions: publicationOptions(beforePush), assertPrivateWriteCurrent: beforePush,
    }),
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
  const lifecycle = createLifecycle();
  const publishVignette = async (input: TasteVignetteApproval, beforePush = source.assertCurrent) => {
    const result = await createVignetteWriter(repository, publicationOptions(beforePush))(input);
    if (input.privacy === 'public') options.onPublished?.();
    return result;
  };
  return {
    close: () => pendingWrites,
    writeProposal: (proposal: TasteProposalRecord, beforePush = source.assertCurrent) => serialize(async () => {
      await beforePush();
      if (!proposal.correctionTarget) {
        const { id, catId, scene, quote, tags, takeaway, dimension, privacy, createdAt, decisionDigest, legacyPublicationRecovery } = proposal;
        const result = await publishVignette({
          id, catId, scene, quote, tags, takeaway, dimension, privacy, createdAt, decisionDigest, legacyPublicationRecovery,
        }, beforePush);
        return { status: 'written' as const, ...result };
      }
      const target = proposal.correctionTarget;
      const sourcePath = sourcePathFromTasteAnchor(target.sourceAnchor);
      if (!sourcePath) return { status: 'write_conflict' as const, error: 'not_available' };
      const requestId = 'taste-correction-' + createHash('sha256').update(proposal.id).digest('hex');
      const result = await createLifecycle(beforePush).apply(proposal.userId, tasteMemoryId(sourcePath), sourcePath, {
        action: 'correct', requestId, expectedRevision: target.expectedRevision, patch: target.suggestedPatch,
      });
      return 'error' in result ? { status: 'write_conflict' as const, error: result.error }
        : { status: 'written' as const, slug: posix.basename(sourcePath, '.md'), path: sourcePath };
    }),
    importCandidates: (ownerUserId: string) =>
      importTasteTakeawayCandidates({ ownerUserId, repository, lifecycleStore: store, storage }),
    dispatch: (value: unknown, browserConfirmed = false) => serialize(async () => {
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
      if (request.operation === 'taste.owner_action') {
        if (!browserConfirmed) return { error: 'not_available' as const };
        const { memoryId, command } = request.input;
        const current = await readTasteMemoryById(repository, userId, Boolean(privateOwnerAccess), memoryId, store);
        const path = current?.sourcePath ?? store.sourcePathForMemoryId(userId, memoryId);
        // Only the plugin's separate private store is independent of a Git publication source.
        const privatePath = path?.startsWith('private/');
        if ((!privatePath || !options.privateRoot) && await repository.publicationSource() === 'no_git')
          return { error: 'not_available' as const };
        await source.assertCurrent();
        if (!path || !validTasteSourcePath(path) || tasteMemoryId(path) !== memoryId ||
          (privatePath && !privateOwnerAccess)) return { error: 'not_available' as const };
        const replay = await lifecycle.recover(userId, memoryId, path, command);
        if (replay) return { ...replay, outcome: 'replayed' as const };
        const result = await lifecycle.apply(userId, memoryId, path, command);
        return 'error' in result ? { error: result.error } : { ...result.receipt, outcome: 'applied' as const };
      }
      const { sourcePath, memoryId, command } = request.input;
      const sourceAllowed = validTasteSourcePath(sourcePath) && tasteMemoryId(sourcePath) === memoryId &&
        (sourcePath.startsWith('docs/') || privateOwnerAccess);
      if (request.operation === 'taste.recover') {
        return sourceAllowed ? lifecycle.recover(userId, memoryId, sourcePath, command) : null;
      }
      if (!sourceAllowed) return { status: 'rejected', error: 'not_available' };
      return lifecycle.apply(userId, memoryId, sourcePath, command);
    }),
  };
}
