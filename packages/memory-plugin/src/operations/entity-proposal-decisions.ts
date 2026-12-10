import { createHash } from 'node:crypto';
import {
  type EntityProposalJournalRequest,
  type MemoryEntityProposalPort,
  entityProposalDecisionDispatchSchema,
  entityProposalReadResultSchema,
} from '@clowder-ai/plugin-memory-contract/proposals';
import {
  EntityConflictInvalidResolutionError,
  EntityConflictStaleError,
  EntityRegistryStore,
  EntitySurfaceConflictError,
} from '../entity/EntityRegistry.js';
import { applyEntityMentionMutation } from '../entity/project-entity-mentions.js';
import { publishEntityMentions } from '../entity/publish-entity-mentions.js';
import type { EntityRecord } from '../entity/registry-types.js';
import type { MemoryHostPorts } from '../host-port.js';
import type { openMemoryStorage } from '../open-memory-storage.js';

const missing = { status: 404, error: 'Proposal not found' } as const;
const foreign = { status: 403, error: 'Proposal does not belong to the current user' } as const;

export function createEntityProposalDispatch(
  storage: Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'runWrite'>,
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  native: MemoryEntityProposalPort,
) {
  const registry = new EntityRegistryStore(storage.db);

  return async (value: unknown, signal?: AbortSignal) => {
    const { input } = entityProposalDecisionDispatchSchema.parse(value);
    const { viewer, userId } = await source.caller();
    if (viewer.type !== 'user') return foreign;
    signal?.throwIfAborted();
    await source.assertCurrent();
    const { proposalId, decidedAt } = input;
    const found = entityProposalReadResultSchema.parse(await native.readEntityProposal({ proposalId }));
    if (found.status !== 'owned') return found.status === 'missing' ? missing : foreign;
    const { proposal } = found;
    if (proposal.ownerUserId !== userId || proposal.proposalId !== proposalId ||
      (proposal.visibilityScope !== 'workspace' && proposal.visibilityScope !== 'private:' + userId)) return foreign;
    const scope = { proposalId, decidedAt };
    const transition = async (command: EntityProposalJournalRequest) => {
      await source.assertCurrent();
      const result = await native.changeEntityProposal(command);
      await source.assertCurrent();
      return result?.proposalId === proposalId && result.ownerUserId === userId ? result : null;
    };
    const already = { status: 409, error: 'Proposal already ' + proposal.status, proposalStatus: proposal.status } as const;
    if (input.action === 'reject' && proposal.status === 'approved') return already;
    if (input.action === 'reject' && proposal.status === 'rejected')
      return { proposalId, status: 'rejected' as const, deduped: true as const };
    if (proposal.status === 'rejected') return already;
    if (proposal.publicationState === 'staged' || proposal.publicationState === 'tombstoned') return {
      status: 409, code: 'APPROVAL_PUBLICATION_NOT_ANCHORED',
      error: 'Approval publication ' + proposalId + ' is ' + proposal.publicationState + '; retry publication before deciding',
    } as const;

    if (input.action === 'reject') {
      const rejected = await transition({ ...scope, action: 'reject', rejectionReason: input.rejectionReason });
      return rejected?.status === 'rejected' ? { proposalId, status: 'rejected' as const } :
        { status: 409, error: 'Proposal status changed concurrently — retry reject', proposalStatus: proposal.status } as const;
    }

    const resolution = input.action === 'resolve' ? input.resolution : undefined;
    const decisionFingerprint = createHash('sha256').update(JSON.stringify([
      input.action, resolution?.action ?? '', resolution?.fingerprint ?? '',
      Object.entries(resolution?.replacementCanonicalNames ?? {}).sort(([left], [right]) => left.localeCompare(right)),
    ])).digest('hex');
    const journal = { ...scope, decisionFingerprint };
    if (proposal.status === 'approved') {
      if (proposal.approvalAttempt?.decidedAt !== decidedAt || proposal.approvalAttempt.fingerprint !== decisionFingerprint)
        return already;
    } else {
      const marked = await transition({ ...journal, action: 'claim' });
      if (marked?.status !== 'approved') return {
        status: 409, error: 'Proposal status changed concurrently', proposalStatus: proposal.status,
      } as const;
    }

    const updatedAt = new Date(decidedAt).toISOString();
    const date = updatedAt.slice(0, 10);
    const incoming: EntityRecord = {
      entityId: proposal.entityId, type: proposal.entityType, canonicalName: proposal.canonicalName,
      aliases: proposal.aliases, stance: proposal.stance, visibilityScope: proposal.visibilityScope, status: 'active',
      provenance: [
        ...proposal.provenance,
        { source: 'proposal', anchor: proposalId, note: 'Approved via Hub by ' + userId, date },
        { source: 'callback-thread', anchor: proposal.sourceThreadId, note: 'Entity proposal birth thread', date },
      ],
      updatedAt,
    };
    let effectProof: string;
    try {
      effectProof = await storage.runWrite(async () => {
        await source.assertCurrent();
        const existing = registry.proposalEffectProof(proposal.entityId, proposalId, userId);
        if (existing) return existing;
        const context = { source: 'proposal-approval' as const, actorId: userId, proposalId, reason: proposal.rationale };
        const mutation = { incoming, resolution, context };
        let effect: string | null = null;
        await publishEntityMentions(storage.db, mutation, () => {
          const entityIds = applyEntityMentionMutation(registry, mutation);
          if (storage.db.memory) registry.refreshMentionsForEntities(entityIds);
          effect = registry.proposalEffectProof(proposal.entityId, proposalId, userId);
          if (!effect) throw new Error('Entity approval effect receipt unavailable');
        }, () => source.assertCurrent(), signal);
        if (!effect) throw new Error('Entity approval effect receipt unavailable');
        return effect;
      });
    } catch (error) {
      const rolledBack = await transition({ ...journal, action: 'rollback' }).catch(() => null);
      if (rolledBack?.status !== 'pending') return { status: 500, error: 'Entity approval result unknown; read back proposal' } as const;
      if (error instanceof EntityConflictStaleError) return {
        status: 409, error: 'entity_conflict_stale', message: error.message, conflict: error.conflict,
      } as const;
      if (error instanceof EntityConflictInvalidResolutionError) return {
        status: 422, error: 'entity_conflict_invalid_resolution', message: error.message, conflict: error.conflict,
      } as const;
      if (error instanceof EntitySurfaceConflictError) {
        const conflict = registry.inspectConflict(incoming, userId);
        return {
          status: 409, error: 'entity_surface_conflict', message: 'Entity registration conflicts with current workspace registry truth',
          incomingEntityId: error.incomingEntityId, conflictingEntityIds: conflict?.candidates.map(({ entityId }) => entityId) ?? [],
          conflictingSurfaces: conflict?.conflictingSurfaces ?? [], reason: conflict?.reason ?? error.reason, conflict,
        } as const;
      }
      return {
        status: 500,
        error: resolution ? 'Entity conflict resolution failed — proposal reverted to pending, retry later'
          : 'Entity registration failed — proposal reverted to pending, retry later',
      } as const;
    }
    const notified = await transition({ ...journal, action: 'announce', effectProof });
    return notified?.status === 'approved' ? { proposalId, status: 'approved' as const, entityId: proposal.entityId } :
      { status: 409, error: 'Proposal status changed concurrently', proposalStatus: 'approved' } as const;
  };
}
