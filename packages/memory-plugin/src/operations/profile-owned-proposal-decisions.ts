import { join } from 'node:path';
import {
  profileProposalDispatchSchema,
  profileProposalRecordSchema,
  profileProposalsByTargetDispatchSchema,
} from '@clowder-ai/plugin-memory-contract/proposals';
import type { ModulePluginHostShape, PluginActionContext, PluginHostActionContext } from '@clowder-ai/plugin-sdk';
import type { openMemoryStorage } from '../open-memory-storage.js';
import { FileProfileRepository } from '../profile/FileProfileRepository.js';
import { assertProfilePathSegment } from '../profile/profile-contract.js';
import { matchesProfilePublication, type OwnedProfileProposal } from '../profile/profile-proposal-import.js';
import type { WorkerProfileProposalStore } from '../profile/profile-proposal-store.js';
import { dispatchProfileApproval } from './profile-approval.js';
import { createProfileProposalDecisionDispatcher } from './profile-proposal-decisions.js';

type Storage = Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'runWrite'>;
type Owner = { userId: string; assertCurrent(): Promise<void> };

function resolveTarget(repository: FileProfileRepository, proposal: OwnedProfileProposal, relationshipKey?: string) {
  const { createdBy: owner, sourceCatId, targetLayer, targetPath, proposalId } = proposal;
  assertProfilePathSegment('proposalId', proposalId);
  assertProfilePathSegment('sourceCatId', sourceCatId);
  const scoped =
    targetLayer === 'primer'
      ? new FileProfileRepository({ dataDir: repository.dataDir, relationshipKeyForCat: () => relationshipKey })
      : repository;
  const primer = targetLayer === 'primer' ? scoped.scopeForPinnedPrimerTarget(owner, sourceCatId, targetPath) : null;
  const lockKey = primer
    ? scoped.resolvePrimerTarget(primer, targetPath)
    : targetLayer === 'capsule'
      ? scoped.resolveCapsuleTarget(owner, targetPath)
      : scoped.resolveCorpusTarget(owner, targetPath);
  return {
    lockKey,
    relationshipKey: primer?.relationshipKey,
    writtenPath: targetLayer === 'capsule' ? repository.capsuleWritePath(owner) : lockKey,
    provenancePath: join(
      repository.profileDir(owner),
      'provenance',
      proposalId + '-' + sourceCatId + '-' + targetLayer + '.md',
    ),
  };
}

export function createOwnedProfileProposalDecisions(
  store: WorkerProfileProposalStore,
  repository: FileProfileRepository,
  storage: Storage,
  members: NonNullable<ModulePluginHostShape['members']> | undefined,
  refreshCapsule?: (owner: string) => void,
  refreshIndex?: (owner: string, assertCurrent: () => Promise<void>) => Promise<'refreshed' | 'skipped'>,
  serializeTarget?: <T>(path: string, run: () => Promise<T>) => Promise<T>,
) {
  const decisionRecord = profileProposalRecordSchema.strip();
  const targetLocks = new Map<string, Promise<unknown>>();
  function serialize<T>(path: string, run: () => Promise<T>) {
    const next = (targetLocks.get(path) ?? Promise.resolve()).catch(() => undefined).then(run);
    targetLocks.set(path, next);
    return next.finally(() => {
      if (targetLocks.get(path) === next) targetLocks.delete(path);
    });
  }

  return async (value: unknown, actor?: PluginActionContext, ownerContext?: PluginHostActionContext) => {
    const request = (value as { operation?: unknown } | null)?.operation === 'profile.proposals.by_target'
      ? profileProposalsByTargetDispatchSchema.parse(value)
      : profileProposalDispatchSchema.parse(value);
    if (actor && (actor.catId !== 'user' || (ownerContext && ownerContext.userId !== actor.userId)))
      return { statusCode: 403 as const, error: 'Proposal does not belong to the current user' };
    if (!ownerContext && (!actor || (!actor.browserAuthority && actor.ownerAuthProvenance !== 'strict')))
      return { statusCode: 403 as const, error: 'Proposal does not belong to the current user' };
    if (ownerContext?.kind === 'owner-http-request' && request.operation === 'profile.proposal.decide' && ownerContext.operation !== 'write')
      return { statusCode: 403 as const, error: 'Proposal decision requires a write owner context' };
    const owner: Owner = ownerContext ?? actor!;
    const { userId } = owner;
    const check = () => owner.assertCurrent();
    await check();
    if (request.operation === 'profile.proposals.by_target') {
      return store.listByTarget(userId, request.input.targetPath).map((proposal) => {
        const { publication, cardMessageId, sourceThreadId, rejectionReason } = proposal;
        const approvalCardRef = publication?.state === 'anchored'
          ? publication.envelope.approvalCardRef
          : cardMessageId ? { threadId: sourceThreadId, messageId: cardMessageId } : undefined;
        return {
          proposalId: proposal.proposalId,
          status: proposal.status,
          expectedRevision: 'sha256:' + proposal.baseContentHash,
          suggestedContent: proposal.afterContent,
          rationale: proposal.rationale,
          sourceCatId: proposal.sourceCatId,
          sourceThreadId,
          createdAt: proposal.createdAt,
          decisionEndpointBase: '/api/profile-updates' as const,
          approvalState: publication?.state ?? 'legacy_unanchored',
          ...(approvalCardRef ? { approvalCardRef } : {}),
          ...(rejectionReason ? { rejectionReason } : {}),
        };
      });
    }
    const { proposalId } = request.input;
    const initial = store.get(proposalId);
    if (!initial) return { statusCode: 404 as const, error: 'Proposal not found' };
    if (initial.createdBy !== userId) return { statusCode: 403 as const, error: 'Proposal does not belong to the current user' };
    let target: ReturnType<typeof resolveTarget> | undefined;
    let targetError: string | undefined;
    if (
      initial?.createdBy === userId &&
      initial.status !== 'approved' &&
      initial.status !== 'rejected' &&
      request.operation === 'profile.proposal.decide' &&
      request.input.action === 'approve' &&
      initial.publication?.state !== 'staged' &&
      initial.publication?.state !== 'tombstoned'
    ) {
      try {
        const relationshipKey =
          initial.targetLayer === 'primer' ? (await members?.get(initial.sourceCatId))?.relationshipKey : undefined;
        await check();
        target = resolveTarget(repository, initial, relationshipKey);
      } catch (error) {
        targetError = error instanceof Error ? error.message : String(error);
      }
    }
    const project = (proposal: OwnedProfileProposal) => {
      const effective =
        proposal.status === 'approving' && target
          ? {
              ...proposal,
              writtenPath: proposal.writtenPath === target.writtenPath ? proposal.writtenPath : undefined,
              provenancePath: proposal.provenancePath === target.provenancePath ? proposal.provenancePath : undefined,
            }
          : proposal;
      return decisionRecord.parse({ ...effective, publicationState: effective.publication?.state });
    };
    const journal = {
      async readProfileProposal() {
        const proposal = store.get(proposalId);
        if (!proposal) return { status: 'missing' as const };
        if (proposal.createdBy !== userId) return { status: 'foreign' as const };
        return { status: 'owned' as const, proposal: project(proposal) };
      },
      async admitProfileProposalDecision({ action }: { action: 'approve' | 'reject' }) {
        const proposal = store.get(proposalId);
        if (!proposal || proposal.createdBy !== userId || !matchesProfilePublication(proposal))
          return { status: 'unavailable' as const };
        if (action === 'reject') return { status: 'ready' as const };
        if (targetError) return { status: 'invalid_target' as const, error: targetError };
        if (!target) return { status: 'unavailable' as const };
        const { relationshipKey, writtenPath, provenancePath } = target;
        return { status: 'ready' as const, relationshipKey, writtenPath, provenancePath };
      },
      async changeProfileProposal(command: Parameters<WorkerProfileProposalStore['change']>[1]) {
        const changed = await store.change(userId, command, target, check);
        return changed ? project(changed) : null;
      },
    };
    const source = {
      async caller() {
        const requestId = ownerContext?.kind === 'owner-http-request'
          ? ownerContext.requestIdentity?.requestId
          : undefined;
        return {
          userId,
          viewer: { type: 'user' as const },
          threadId: actor?.threadId ?? 'owner-http',
          invocationId: actor?.invocationId ?? requestId ?? 'owner-http',
        };
      },
      assertCurrent: check,
    };
    const run = createProfileProposalDecisionDispatcher(source, journal, async (effect) => {
      // An empty legacy pin can be displayed or rejected, but it never matches a write.
      if (effect.input.expectedRevision === 'sha256:') return { outcome: 'stale_revision' };
      const result = await dispatchProfileApproval(repository, storage, source, effect);
      if (result.outcome === 'written') refreshCapsule?.(userId);
      return result;
    });
    const decide = async () => {
      const result = await run(value);
      if (request.operation !== 'profile.proposal.decide' || !('recovered' in result) || !refreshIndex) return result;
      const indexRefreshStatus = await refreshIndex(userId, check).catch((error: unknown) => {
        console.warn('[memory] Profile collection index refresh failed', error);
        return 'error' as const;
      });
      return { ...result, indexRefreshStatus };
    };
    return target ? (serializeTarget ?? serialize)(target.lockKey, decide) : decide();
  };
}
