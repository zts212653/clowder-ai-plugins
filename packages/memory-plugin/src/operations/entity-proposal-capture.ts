import { isDeepStrictEqual } from 'node:util';
import {
  type EntityProposalCaptureResult,
  type MemoryEntityProposalCapturePort,
  entityProposalCaptureDispatchSchema,
} from '@clowder-ai/plugin-memory-contract/proposals';
import type { MemoryHostPorts } from '../host-port.js';

export async function dispatchEntityProposalCapture(
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  native: MemoryEntityProposalCapturePort,
  value: unknown,
): Promise<EntityProposalCaptureResult> {
  const { input } = entityProposalCaptureDispatchSchema.parse(value);
  const { userId, threadId, viewer } = await source.caller();
  if (viewer.type !== 'cat') return { statusCode: 403, error: 'invalid_action' };
  const { catId } = viewer;
  await source.assertCurrent();

  const existingId = await native.lookupEntityCapture();
  if (existingId) {
    const existing = await native.readEntityCapture({ proposalId: existingId });
    if (existing.status !== 'missing') return recover(existing, true);
  }

  const { proposalId, reserved } = await native.reserveEntityCapture();
  const reference = { proposalId };
  if (!reserved) {
    const existing = await native.readEntityCapture(reference);
    if (existing.status !== 'missing') return recover(existing, false);
    return {
      statusCode: 503,
      error: 'Proposal reservation in-flight by a concurrent request; retry shortly',
      status: 'retryable',
      retryAfter: 1,
    };
  }

  const proposal = await native.createEntityCapture(reference).catch(async (error: unknown) => {
    await native.releaseEntityCapture(reference).catch(() => {});
    throw error;
  });
  await native.publishEntityCapture(reference);
  return { proposalId: proposal.proposalId, status: proposal.status, entityId: proposal.entityId };

  async function recover(
    existing: Exclude<Awaited<ReturnType<MemoryEntityProposalCapturePort['readEntityCapture']>>, { status: 'missing' }>,
    recoverStaged: boolean,
  ): Promise<EntityProposalCaptureResult> {
    if (existing.status === 'foreign') return { statusCode: 409, error: 'client_request_conflict' };
    const { proposal } = existing;
    if (proposal.publicationState === 'staged' && proposal.sourceThreadId !== threadId) {
      return {
        statusCode: 409,
        error: 'Staged proposal recovery must run in its original thread',
        status: 'origin_thread_required',
        sourceThreadId: proposal.sourceThreadId,
      };
    }
    if (
      proposal.ownerUserId !== userId ||
      proposal.sourceCatId !== catId ||
      proposal.sourceThreadId !== threadId ||
      proposal.entityId !== input.entityId ||
      proposal.entityType !== input.entityType ||
      proposal.canonicalName !== input.canonicalName ||
      proposal.stance !== input.stance ||
      proposal.visibilityScope !== input.visibilityScope ||
      proposal.rationale !== input.rationale ||
      !isDeepStrictEqual(proposal.aliases, input.aliases) ||
      !isDeepStrictEqual(proposal.provenance, input.provenance)
    ) {
      return { statusCode: 409, error: 'client_request_conflict' };
    }
    const reference = { proposalId: proposal.proposalId };
    if (!(await native.isEntityCaptureOriginCurrent(reference))) {
      return { statusCode: 409, error: 'origin_not_eligible' };
    }
    if (!recoverStaged && proposal.publicationState !== 'anchored') {
      return {
        statusCode: 503,
        error: 'Proposal publication is still in-flight; retry shortly',
        status: 'retryable',
        retryAfter: 1,
      };
    }
    const recovered = proposal.publicationState === 'staged';
    if (recovered || proposal.publicationState === 'anchored') {
      await native.publishEntityCapture(reference);
    }
    return {
      ...reference,
      status: proposal.status,
      entityId: proposal.entityId,
      ...(recovered ? { recovered: true } : { deduped: true }),
    };
  }
}
