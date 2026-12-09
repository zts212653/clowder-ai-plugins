import {
  applyDeferredDisposeResultSchema,
  bindDeferredDisposeResultSchema,
  captureCandidateIdSchema,
  peopleDeferredActionInputSchema,
  type MemoryPeopleOpportunityPort,
  type DeferredPersonMemoryReceipt,
  type MemoryPeopleDeferredActionsPort,
  deferredPersonMemoryReceiptSchema,
  ownerDeferredReceiptReadResultSchema,
  peopleOwnerDeferredActionInputSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import type { MemoryHostPorts } from '../host-port.js';
import { admitPeopleOpportunity, recordPeopleOpportunity } from '../people/person-memory-write-opportunity.js';
import { deferredOwnerRevision } from './people-deferred-read.js';

function withdrawnReceipt(receipt: DeferredPersonMemoryReceipt, at: number) {
  return deferredPersonMemoryReceiptSchema.parse({
    receiptId: receipt.receiptId, ownerUserId: receipt.ownerUserId, requesterCatId: receipt.requesterCatId,
    dedupeHash: receipt.dedupeHash, ...(receipt.writeOpportunityLineage ? { writeOpportunityLineage: receipt.writeOpportunityLineage } : {}),
    state: 'withdrawn', retention: receipt.retention, createdAt: receipt.createdAt, updatedAt: at,
  });
}

export async function dispatchPeopleOwnerDeferredAction(
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  port: MemoryPeopleDeferredActionsPort,
  value: unknown,
  now = Date.now(),
) {
  const request = peopleOwnerDeferredActionInputSchema.parse(value);
  const { action, receiptId, requestId, expectedRevision } = request;
  const unavailable = { error: 'deferred_memory_unavailable' } as const;
  const missing = { error: 'not_available' } as const;
  const stale = { error: 'stale_revision' } as const;
  const blocked = { error: 'receipt_not_withdrawable' } as const;
  const replayed = { action, outcome: 'replayed' } as const;
  const applied = { action, outcome: 'applied' } as const;
  try {
    const caller = await source.caller();
    // Native checks the exact callback grant or direct-local Owner before reading the receipt.
    if (caller.viewer.type === 'user' && !caller.privateOwnerAccess) return { error: 'invalid_action' };
    await source.assertCurrent();
    const read = async () => {
      const result = ownerDeferredReceiptReadResultSchema.parse(await port.readOwnerDeferredReceipt({ receiptId }));
      const parsed = result.raw ? deferredPersonMemoryReceiptSchema.parse(JSON.parse(result.raw)) : null;
      const receipt = parsed && parsed.receiptId === receiptId && parsed.ownerUserId === caller.userId ? parsed : null;
      return { ...result, receipt };
    };
    const { raw, receipt, lineageInvalidationAvailable } = await read();
    if (!raw || !receipt) return action === 'forget' ? replayed : missing;
    if (receipt.state === 'proposed') return { error: 'proposal_bound', proposalId: receipt.proposalId };
    if (action === 'withdraw' && (receipt.ownerForget || receipt.state === 'not_actionable')) return blocked;
    if (receipt.writeOpportunityLineage && !lineageInvalidationAvailable) {
      return action === 'withdraw' ? unavailable : { error: 'write_opportunity_invalidation_unavailable' };
    }
    const invalidate = async (
      target: DeferredPersonMemoryReceipt, expectedRaw: string, reason: 'source_forgotten' | 'superseded',
    ) => {
      await source.assertCurrent();
      if (target.writeOpportunityLineage) await port.invalidateOwnerDeferredReceipt({ receiptId, requestId, expectedRaw, reason });
    };
    const scope = { receiptId, requestId, expectedRevision, expectedRaw: raw };
    if (action === 'withdraw') {
      if (receipt.state === 'withdrawn') {
        await invalidate(receipt, raw, 'superseded');
        return replayed;
      }
      if (deferredOwnerRevision(receipt) !== expectedRevision) return stale;
      const updatedReceipt = withdrawnReceipt(receipt, now);
      await source.assertCurrent();
      const result = await port.commitOwnerDeferredReceipt({ kind: 'withdraw', ...scope, updatedReceipt });
      if (result === 'CONFLICT') return blocked;
      if (result === 'NOT_AVAILABLE') return missing;
      if (result === 'STALE_REVISION') return stale;
      if (result !== 'WITHDRAWN' && result !== 'REPLAYED') return unavailable;
      const settled = await read();
      if (!settled.raw || !settled.receipt || settled.receipt.state !== 'withdrawn') return unavailable;
      await invalidate(settled.receipt, settled.raw, 'superseded');
      return result === 'WITHDRAWN' ? applied : replayed;
    }

    const pending = receipt.ownerForget;
    if (pending?.requestId === requestId) {
      if (pending.expectedRevision !== expectedRevision) return { error: 'idempotency_conflict' };
    } else if (deferredOwnerRevision(receipt) !== expectedRevision) return stale;
    const updatedReceipt = pending ? receipt : deferredPersonMemoryReceiptSchema.parse({
      ...withdrawnReceipt(receipt, now), ownerForget: { requestId, expectedRevision },
    });
    await source.assertCurrent();
    const prepared = await port.commitOwnerDeferredReceipt({ kind: 'prepare_forget', ...scope, updatedReceipt });
    if (prepared === 'ALREADY_ABSENT') return replayed;
    if (prepared === 'STALE_REVISION') return stale;
    if (prepared === 'CONFLICT') return { error: 'conflict' };
    if (prepared.startsWith('PROPOSAL_BOUND:'))
      return { error: 'proposal_bound', proposalId: captureCandidateIdSchema.parse(prepared.slice('PROPOSAL_BOUND:'.length)) };
    if (!prepared.startsWith('PREPARED:') && !prepared.startsWith('REPLAYED:')) return unavailable;
    const settled = await read();
    const plan = settled.receipt?.ownerForget;
    if (!settled.raw || !settled.receipt || !plan || settled.receipt.state !== 'withdrawn') return unavailable;
    await invalidate(settled.receipt, settled.raw, 'source_forgotten');
    const result = await port.commitOwnerDeferredReceipt({
      kind: 'finish_forget', ...scope, expectedRaw: settled.raw, ownerForgetRequestId: plan.requestId,
    });
    await source.assertCurrent();
    return result === '1' ? applied : result === '0' ? replayed : unavailable;
  } catch {
    return unavailable;
  }
}

export async function dispatchPeopleDeferredDispose(
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  native: MemoryPeopleOpportunityPort,
  value: unknown,
) {
  const request = peopleDeferredActionInputSchema.parse(value);
  if (request.action !== 'dispose' || !native.bindDeferredDispose || !native.applyDeferredDispose)
    return { error: 'deferred_memory_unavailable' };
  const { viewer, userId, threadId, invocationId, triggerMessageId } = await source.caller();
  const conflict = { error: 'deferred_receipt_conflict' };
  if (viewer.type !== 'cat' || !triggerMessageId) return conflict;
  const { receiptId, claimId, disposition, writeOpportunityRef } = request;
  const command = { receiptId, claimId, disposition };
  await source.assertCurrent();
  const bound = bindDeferredDisposeResultSchema.parse(await native.bindDeferredDispose(command));
  await source.assertCurrent();
  if (bound.status === 'conflict') return conflict;

  const { lineage } = bound;
  const mismatch = { error: 'write_opportunity_ref_mismatch' };
  const noAuthority = { error: 'write_opportunity_terminal_authority_unavailable' };
  if ((lineage !== undefined) !== (writeOpportunityRef !== undefined)) return mismatch;
  let proofRef: string | undefined;
  if (lineage) {
    const opportunity = await admitPeopleOpportunity(native, source, { userId, catId: viewer.catId, threadId, invocationId }, {
      kind: 'abstain', ref: writeOpportunityRef,
    });
    if ('error' in opportunity) {
      if (opportunity.reason === 'write_opportunity_ref_mismatch') return mismatch;
      return opportunity.error === 'write_opportunity_disposition_unavailable' ? noAuthority : opportunity;
    }
    if (opportunity.status === 'absent')
      return { error: 'write_opportunity_ref_rejected', reason: 'write_opportunity_ref_required' };
    const next = opportunity.lineage;
    const identity = next.dedupeLineage.slice('write_lineage_'.length).slice(0, 24);
    const generationId = `write_opp_${identity}${next.generation.toString(16).padStart(8, '0')}`;
    if (
      next.dedupeLineage !== lineage.dedupeLineage ||
      next.reflexId !== lineage.reflexId ||
      next.reflexVersion !== lineage.reflexVersion ||
      next.generation !== lineage.generation + 1 ||
      next.opportunityId !== generationId
    ) return mismatch;
    proofRef = opportunity.proofRef;
    const rejection = await recordPeopleOpportunity(native, source, { kind: 'abstain', proofRef, reasonCode: 'insufficient_owner_evidence' });
    if (rejection)
      return rejection.error === 'write_opportunity_disposition_unavailable' ? noAuthority : rejection;
  }

  await source.assertCurrent();
  const result = applyDeferredDisposeResultSchema.parse(await native.applyDeferredDispose({ ...command, ...(proofRef ? { proofRef } : {}) }));
  await source.assertCurrent();
  if (result.status === 'not_available') return { error: 'not_available' };
  return result.status === 'conflict' ? conflict : { receiptId, status: result.status };
}
