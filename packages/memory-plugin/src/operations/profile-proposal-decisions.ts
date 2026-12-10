import {
  type CapsuleApprovalRequest,
  type CorpusApprovalRequest,
  type PrimerApprovalRequest,
  type ProfileApprovalResult,
} from '@clowder-ai/plugin-memory-contract/profile';
import {
  type MemoryProfileProposalPort,
  type ProfileProposalJournalRequest,
  type ProfileProposalRecord,
  profileProposalDispatchSchema,
  profileProposalReadSchema,
} from '@clowder-ai/plugin-memory-contract/proposals';
import type { MemoryHostPorts } from '../host-port.js';
import { profileRevisionOf } from '../profile/profile-revision.js';

type ApprovalEffect = (request: CapsuleApprovalRequest | CorpusApprovalRequest | PrimerApprovalRequest) => Promise<ProfileApprovalResult>;
const missing = { statusCode: 404, error: 'Proposal not found' } as const;
const foreign = { statusCode: 403, error: 'Proposal does not belong to the current user' } as const;

function invalidate(proposal: ProfileProposalRecord) {
  return {
    cacheInvalidation: {
      ownerUserId: proposal.createdBy,
      ...(proposal.targetLayer === 'primer' ? { sourceCatId: proposal.sourceCatId } : {}),
    },
  };
}

function failure(error: unknown, proposal?: ProfileProposalRecord) {
  return {
    statusCode: 500 as const,
    error: error instanceof Error ? error.message : String(error),
    ...(proposal?.writtenPath ? invalidate(proposal) : {}),
  };
}

function unavailable(proposal: ProfileProposalRecord, uncertain = false) {
  return {
    statusCode: 503 as const,
    error: proposal.targetLayer + '_approval_unavailable',
    recovery: 'retry_same_approval' as const,
    ...(proposal.writtenPath || uncertain ? invalidate(proposal) : {}),
  };
}

function approved(proposal: ProfileProposalRecord, recovered: boolean) {
  return {
    proposalId: proposal.proposalId,
    status: 'approved' as const,
    writtenPath: proposal.writtenPath,
    recovered,
    revision: profileRevisionOf(proposal.afterContent),
    targetLayer: proposal.targetLayer,
    ...(proposal.writtenPath ? invalidate(proposal) : {}),
  };
}

export function createProfileProposalDecisionDispatcher(
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  native: MemoryProfileProposalPort,
  write?: ApprovalEffect,
) {
  return async (value: unknown) => {
    const request = profileProposalDispatchSchema.parse(value);
    const { userId, viewer } = await source.caller();
    if (viewer.type !== 'user') return foreign;
    await source.assertCurrent();

    const { proposalId } = request.input;
    const read = profileProposalReadSchema.parse(await native.readProfileProposal({ proposalId }));
    await source.assertCurrent();
    if (read.status !== 'owned') return read.status === 'missing' ? missing : foreign;
    let { proposal } = read;
    if (proposal.proposalId !== proposalId || proposal.createdBy !== userId) return foreign;
    if (request.operation === 'profile.proposal.get') return { proposalId, status: proposal.status };
    const initialStatus = proposal.status;
    const decision = request.input;
    if (decision.action === 'reject') {
      if (initialStatus === 'approved')
        return { statusCode: 409 as const, error: 'Proposal already approved', status: initialStatus };
      if (initialStatus === 'rejected') return { proposalId, status: initialStatus, deduped: true as const };
    }

    if (proposal.publicationState === 'staged' || proposal.publicationState === 'tombstoned') {
      return {
        statusCode: 409 as const,
        error: 'Approval publication ' + proposalId + ' is ' + proposal.publicationState + '; retry publication before deciding',
        code: 'APPROVAL_PUBLICATION_NOT_ANCHORED' as const,
      };
    }
    if (decision.action === 'approve') {
      if (initialStatus === 'approved') return approved(proposal, false);
      if (initialStatus === 'rejected')
        return { statusCode: 409 as const, error: 'Proposal already rejected', status: initialStatus };
    }
    const grant = await native.admitProfileProposalDecision({ proposalId, action: decision.action });
    if (grant.status === 'invalid_target') return failure(grant.error);
    if (grant.status !== 'ready') return unavailable(proposal);
    await source.assertCurrent();

    if (decision.action === 'reject') {
      const changed = await change({ proposalId, action: 'reject', rejectionReason: decision.rejectionReason });
      return changed?.status === 'rejected'
        ? { proposalId, status: changed.status }
        : { statusCode: 409 as const, error: 'Proposal status changed concurrently — retry reject', status: initialStatus };
    }

    const { relationshipKey, writtenPath, provenancePath } = grant;
    if (!writtenPath || !provenancePath || (proposal.targetLayer === 'primer' && !relationshipKey))
      return unavailable(proposal);
    const locked = profileProposalReadSchema.parse(await native.readProfileProposal({ proposalId }));
    await source.assertCurrent();
    if (locked.status !== 'owned') return locked.status === 'missing' ? missing : foreign;
    if (locked.proposal.proposalId !== proposalId || locked.proposal.createdBy !== userId) return foreign;
    if (locked.proposal.targetLayer !== proposal.targetLayer || locked.proposal.targetPath !== proposal.targetPath ||
      locked.proposal.sourceCatId !== proposal.sourceCatId) return concurrent();
    proposal = locked.proposal;
    if (proposal.status === 'approved') return approved(proposal, false);
    if (proposal.status === 'rejected')
      return { statusCode: 409 as const, error: 'Proposal already rejected', status: proposal.status };
    const recovered = proposal.status === 'approving';
    if (!recovered) {
      const claim = await change({ proposalId, action: 'claim' });
      if (!claim || claim.status !== 'approving') return concurrent();
      proposal = claim;
    }

    if (!proposal.writtenPath) {
      if (!write) {
        if (!recovered) await change({ proposalId, action: 'rollback' });
        return unavailable(proposal);
      }
      let result: ProfileApprovalResult;
      try {
        result = await write(step('content'));
      } catch {
        // If the step's result is lost, the durable approving identity permits exact-content recovery.
        return unavailable(proposal, true);
      }
      if (result.outcome !== 'written') {
        await change({ proposalId, action: 'rollback' });
        return result.outcome === 'stale_revision' ? {
          statusCode: 409 as const,
          error: 'Primer changed since propose (optimistic lock); re-propose',
          status: 'stale' as const,
        } : failure(result.outcome);
      }
      const afterContent = { ...proposal, writtenPath };
      try {
        proposal = await change({ proposalId, action: 'checkpoint', step: 'content' }) ?? afterContent;
      } catch (error) {
        return failure(error, afterContent);
      }
    }

    if (!proposal.provenancePath) {
      if (!write) return unavailable(proposal);
      let result: ProfileApprovalResult;
      try {
        result = await write(step('provenance'));
      } catch {
        return unavailable(proposal);
      }
      if (result.outcome !== 'written') return failure(result.outcome, proposal);

      const afterProvenance = { ...proposal, provenancePath };
      try {
        proposal = await change({ proposalId, action: 'checkpoint', step: 'provenance' }) ?? afterProvenance;
      } catch (error) {
        return failure(error, afterProvenance);
      }
    }
    try {
      const finalized = await change({ proposalId, action: 'finalize' });
      return finalized?.status === 'approved' ? approved(finalized, recovered) : concurrent(proposal);
    } catch (error) {
      return failure(error, proposal);
    }

    async function change(command: ProfileProposalJournalRequest) {
      await source.assertCurrent();
      const next = await native.changeProfileProposal(command);
      await source.assertCurrent();
      if (next && (next.proposalId !== proposalId || next.createdBy !== userId)) throw new Error('Profile proposal changed owner');
      return next;
    }

    function concurrent(current?: ProfileProposalRecord) {
      return {
        statusCode: 409 as const,
        error: 'Proposal status changed concurrently — retry approve',
        status: initialStatus,
        ...(current?.writtenPath ? invalidate(current) : {}),
      };
    }

    function step(step: 'content' | 'provenance'): Parameters<ApprovalEffect>[0] {
      const input = {
        step,
        proposalId,
        sourceCatId: proposal.sourceCatId,
        sourceThreadId: proposal.sourceThreadId,
        rationale: proposal.rationale,
        signalProvenance: proposal.signalProvenance,
        expectedRevision: 'sha256:' + proposal.baseContentHash,
        beforeContent: proposal.beforeContent,
        afterContent: proposal.afterContent,
        recovering: recovered,
      };
      return proposal.targetLayer === 'primer'
        ? { operation: 'profile.approvePrimer', input: { ...input, relationshipKey: relationshipKey! } }
        : { operation: proposal.targetLayer === 'corpus' ? 'profile.approveCorpus' : 'profile.approveCapsule', input };
    }
  };
}
