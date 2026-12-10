import { createHash } from 'node:crypto';
import {
  type DeferredPersonMemoryReceipt,
  type DeferredPersonMemoryResolvedSource,
  type DeferredPersonMemorySourceInput,
  type MemoryPeopleDeferredCapturePort,
  type MemoryPeopleOpportunityPort,
  type MemoryPeopleLegacyReadPort,
  type OwnerMessageSourceResult,
  deferredPersonMemoryReceiptSchema,
  deferredWriteOpportunityReceiptV1Schema,
  memoryPeopleOwnerMessageResultSchema,
  peopleAbstainInputSchema,
  peopleDeferInputSchema,
  stageDeferredCaptureResultSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import type { EntityRegistryStore } from '../entity/EntityRegistry.js';
import type { MemoryHostPorts } from '../host-port.js';
import {
  canonicalizeDeferredPersonMemoryCoordinates,
  personMemoryDeltaFingerprint,
} from '../people/person-memory-delta-lineage.js';
import { normalizeCandidatePhrase, resolveRegisteredPeopleTarget } from '../people/people-registered-target.js';
import {
  digestPersonMemorySourceMaterial,
  explicitlyConfirmsAccuracy,
  ownerMessageTextProof,
} from '../people/person-memory-owner-source-provenance.js';
import { admitPeopleOpportunity, recordPeopleOpportunity } from '../people/person-memory-write-opportunity.js';
import { deferredOwnerRevision } from './people-deferred-read.js';

export async function dispatchPeopleAbstain(
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  value: unknown,
  native?: MemoryPeopleOpportunityPort,
) {
  const request = peopleAbstainInputSchema.parse(value);
  const caller = await source.caller();
  if (caller.viewer.type !== 'cat') return { error: 'not_available' };
  await source.assertCurrent();
  const binding = await admitPeopleOpportunity(native, source, {
    userId: caller.userId, catId: caller.viewer.catId, invocationId: caller.invocationId, threadId: caller.threadId,
  }, { kind: 'abstain', ref: request.writeOpportunityRef });
  if ('error' in binding) return binding;
  if (native && binding.status === 'resolved') {
    const failure = await recordPeopleOpportunity(native, source, {
      kind: 'abstain', proofRef: binding.proofRef, reasonCode: request.reasonCode,
    });
    if (failure) return failure;
  }
  return { status: 'recorded' };
}

type CaptureOpportunity = Extract<Awaited<ReturnType<typeof admitPeopleOpportunity>>, { status: 'resolved' }>;
type Reentry = NonNullable<ReturnType<typeof peopleDeferInputSchema.parse>['reentryReceipt']>;
type LocalDefer = {
  bindReentry(input: Reentry): Promise<DeferredPersonMemoryReceipt | null>;
  resolveOpportunity(ref: Parameters<typeof admitPeopleOpportunity>[3]['ref'], now: number):
    Omit<CaptureOpportunity, 'proofRef'> | { status: 'absent' } | { error: string; reason?: string };
  invalidate(ref: CaptureOpportunity['lineage']): Promise<boolean>;
  commit(input: { receipt: DeferredPersonMemoryReceipt; reentry?: Reentry }): Promise<
    ReturnType<typeof stageDeferredCaptureResultSchema.parse> | { error: string; reason?: string }
  >;
};

export async function dispatchPeopleDefer(
  registry: Pick<EntityRegistryStore, 'resolveExactAlias'>,
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  read: Pick<MemoryPeopleLegacyReadPort, 'get' | 'members' | 'readProposalMessage'>,
  store: MemoryPeopleDeferredCapturePort | undefined,
  value: unknown,
  now = Date.now(),
  native?: MemoryPeopleOpportunityPort,
  local?: LocalDefer,
) {
  const request = peopleDeferInputSchema.parse(value);
  const auth = await source.caller();
  const { viewer, userId, threadId, triggerMessageId, invocationId } = auth;
  if (viewer.type !== 'cat' || !triggerMessageId) return { error: 'exact_invocation_origin_required' };
  const readProposalMessage = read.readProposalMessage?.bind(read);
  if (!readProposalMessage) return { error: 'deferred_memory_unavailable' };
  await source.assertCurrent();
  const readMessage = async (input: { messageId: string; attachmentLocator?: Extract<DeferredPersonMemorySourceInput, {kind:'message_attachment'}>['attachmentLocator'] }): Promise<OwnerMessageSourceResult> =>
    memoryPeopleOwnerMessageResultSchema.parse(await readProposalMessage(input));
  if (local && request.reentryReceipt && !request.writeOpportunityRef) return { error: 'write_opportunity_reentry_receipt_unexpected' };
  const reentry = local && request.reentryReceipt ? await local.bindReentry(request.reentryReceipt) : undefined;
  if (local && request.reentryReceipt && !reentry?.originMessageRef) return { error: 'deferred_receipt_conflict' };
  const originRef = reentry?.originMessageRef ?? { kind: 'message' as const, threadId, messageId: triggerMessageId };
  const origin = await readMessage({ messageId: originRef.messageId });
  if (origin.status !== 'ready' || origin.threadId !== originRef.threadId || origin.messageId !== originRef.messageId)
    return { error: 'invocation_origin_not_eligible' };
  if (request.writeOpportunityRef && !native && !local)
    return { error: 'write_opportunity_disposition_unavailable', reason: 'write_opportunity_durable_authority_unavailable' };

  if (request.reentryReceipt && !request.writeOpportunityRef) return { error: 'write_opportunity_reentry_receipt_unexpected' };

  const registryBinding = await resolveRegisteredPeopleTarget(registry, read, userId, request.subject);
  if (registryBinding.kind !== 'registered_entity' && registryBinding.kind !== 'registered_person')
    return { error: 'known_person_not_available' };
  const normalizedSubject = normalizeCandidatePhrase(request.subject);

  if (!normalizedSubject) return { error: 'invalid_subject' };

  async function captureSources() {
    const coordinates: DeferredPersonMemoryResolvedSource[] = [];
    let ready = true;
    for (const requested of request.sources) {
      const message = await readMessage({
        messageId: requested.messageId,
        ...(requested.kind === 'message_attachment' ? { attachmentLocator: requested.attachmentLocator } : {}),
      });
      if (message.status !== 'ready' || message.messageId !== requested.messageId) return { error: 'source_not_eligible' };
      const sourceRef = { kind: 'message' as const, threadId: message.threadId, messageId: message.messageId };
      if (requested.kind === 'message') {
        coordinates.push({
          kind: 'message', sourceRef,
          resolvedDigest: digestPersonMemorySourceMaterial(ownerMessageTextProof(message).messageProof),
        });
        continue;
      }
      if (!message.selectedAttachment) return { error: 'attachment_not_available' };
      let confirmationSourceRef;
      if (requested.confirmationMessageId) {
        const confirmation = await readMessage({ messageId: requested.confirmationMessageId });
        if (confirmation.status !== 'ready' || confirmation.messageId !== requested.confirmationMessageId ||
          !explicitlyConfirmsAccuracy(ownerMessageTextProof(confirmation).segments)) return { error: 'invalid_attachment_confirmation' };
        confirmationSourceRef = { kind: 'message' as const, threadId: confirmation.threadId, messageId: confirmation.messageId };
      } else {
        ready = false;
      }
      coordinates.push({
        kind: 'message_attachment', sourceRef, attachmentLocator: requested.attachmentLocator,
        resolvedDigest: digestPersonMemorySourceMaterial(message.selectedAttachment),
        ...(confirmationSourceRef ? { confirmationSourceRef } : {}),
      });
    }
    const canonical = canonicalizeDeferredPersonMemoryCoordinates(coordinates);
    if (canonical.status === 'duplicate') return { error: 'duplicate_source_coordinate' };
    return {
      ready, coordinates: canonical.coordinates,
      bundleDigest: digestPersonMemorySourceMaterial(canonical.coordinates.map((coordinate) => ({
        kind: coordinate.kind, sourceRef: coordinate.sourceRef,
        ...(coordinate.kind === 'message_attachment' ? {
          attachmentLocator: coordinate.attachmentLocator, confirmationSourceRef: coordinate.confirmationSourceRef,
        } : {}),
        resolvedDigest: coordinate.resolvedDigest,
      }))),
    };
  }

  const bundle = await captureSources();
  if ('error' in bundle) return { error: bundle.error };
  const preflight = await captureSources();
  if ('error' in preflight) return { error: preflight.error };
  if (bundle.bundleDigest !== preflight.bundleDigest) return { error: 'source_drift' };
  const receiptId = 'deferred_person_' +
    createHash('sha256').update([userId, viewer.catId, request.clientRequestId].join('\0')).digest('hex').slice(0, 32);
  const destinationReceiptId = request.reentryReceipt?.receiptId ?? receiptId;
  await source.assertCurrent();
  if (!local && request.reentryReceipt && (
    !store?.bindDeferredCaptureReentry || !store.rearmDeferredCapture ||
    !(await store.bindDeferredCaptureReentry(request.reentryReceipt))
  )) return { error: 'deferred_receipt_conflict' };
  const binding = local ? local.resolveOpportunity(request.writeOpportunityRef, now) : await admitPeopleOpportunity(native, source, {
    userId, catId: viewer.catId, threadId, invocationId,
  }, { kind: 'defer', ref: request.writeOpportunityRef });
  if ('error' in binding) return binding;
  const bound = binding.status === 'resolved' ? binding : undefined;
  if (request.reentryReceipt && !bound) return { error: 'write_opportunity_reentry_receipt_unexpected' };
  if (bound && bound.lineage.generation > 1 && !request.reentryReceipt)
    return { error: 'write_opportunity_reentry_receipt_required' };
  if (bound && bound.recordedAt + 1 >= bound.record.expiresAt)
    return { error: 'write_opportunity_ref_rejected', reason: 'expired' };
  const proofRef = bound && 'proofRef' in bound && typeof bound.proofRef === 'string' ? bound.proofRef : undefined;
  const lineage = bound && {
    writeOpportunityLineage: bound.lineage,
    writeOpportunityReceipt: deferredWriteOpportunityReceiptV1Schema.parse({
      ...bound.lineage, v: 1, receiptId: destinationReceiptId, sourceRefs: bound.record.sourceRefs,
      eligibleAt: bound.recordedAt + 1, expiresAt: bound.record.expiresAt, rearmPredicate: bound.record.rearmPredicate,
      destinationProposalContract: bound.record.destinationProposalContract, state: 'deferred',
    }),
  };
  const recordedAt = bound?.recordedAt ?? now;
  const dedupeHash = personMemoryDeltaFingerprint(registryBinding, bundle.coordinates);
  await source.assertCurrent();
  const receipt = deferredPersonMemoryReceiptSchema.parse({
    receiptId: destinationReceiptId, ownerUserId: userId, requesterCatId: viewer.catId, invocationId,
    originMessageRef: originRef, subject: request.subject, normalizedSubject, registryBinding, sourceCoordinates: bundle.coordinates,
    sourceBundleDigest: bundle.bundleDigest, dedupeHash, ...lineage,
    state: bundle.ready ? 'deferred' : 'awaiting_confirmation', retention: 'owner_controlled_no_ttl',
    createdAt: recordedAt, updatedAt: recordedAt,
  });
  if (local) {
    const current = await captureSources();
    if ('error' in current || current.bundleDigest !== bundle.bundleDigest) {
      if (bound && !(await local.invalidate(bound.lineage))) return { error: 'write_opportunity_invalidation_unavailable' };
      return { error: 'source_drift' };
    }
  }
  const staged = local
    ? await local.commit({ receipt, reentry: request.reentryReceipt })
    : store ? stageDeferredCaptureResultSchema.parse(lineage && proofRef && request.reentryReceipt && store.rearmDeferredCapture
      ? await store.rearmDeferredCapture({ ...request.reentryReceipt, ...lineage, proofRef, dedupeHash })
      : await store.stageDeferredCapture({ clientRequestId: request.clientRequestId, receipt, ...(proofRef ? { proofRef } : {}) }))
    : { error: 'deferred_memory_unavailable' };
  if ('error' in staged) return staged;
  if (staged.outcome === 'already_proposed') return { error: 'delta_already_proposed', proposalId: staged.proposalId };
  if (staged.outcome === 'not_available') return { error: 'write_opportunity_reentry_receipt_not_available' };
  if (!('receipt' in staged) || staged.receipt.ownerUserId !== userId) return { error: 'deferred_receipt_conflict' };
  if (bound && (destinationReceiptId !== staged.receipt.receiptId ||
      JSON.stringify(staged.receipt.writeOpportunityLineage) !== JSON.stringify(bound.lineage)))
    return { error: 'deferred_receipt_conflict' };
  if (store && !local) {
    const abort = async () => {
      await source.assertCurrent();
      await store.abortDeferredCapture({
        clientRequestId: request.clientRequestId, receiptId: destinationReceiptId,
        expectedRevision: deferredOwnerRevision(staged.receipt), ...(proofRef ? { proofRef } : {}),
      });
    };
    const current = await captureSources();
    if ('error' in current || current.bundleDigest !== bundle.bundleDigest) {
      if (proofRef && native) {
        await source.assertCurrent();
        if (!(await native.invalidateOpportunity({ proofRef, reason: 'source_corrected' }).catch(() => false)))
          return { error: 'write_opportunity_invalidation_unavailable' };
      }
      if ((staged.outcome === 'created' || staged.outcome === 'rearmed') && staged.receipt.receiptId === destinationReceiptId)
        await abort();
      return { error: 'source_drift' };
    }
    if (proofRef && native) {
      const failure = await recordPeopleOpportunity(native, source, { proofRef, kind: 'defer', receiptId: destinationReceiptId });
      if (failure) {
        if (failure.error === 'write_opportunity_generation_conflict') await abort();
        return failure;
      }
    }
  }
  await source.assertCurrent();
  return {
    receiptId: staged.receipt.receiptId, status: staged.receipt.state,
    deduped: staged.outcome !== 'created' && staged.outcome !== 'rearmed',
  };
}
