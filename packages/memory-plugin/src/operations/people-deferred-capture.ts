import { createHash } from 'node:crypto';
import {
  type DeferredPersonMemoryResolvedSource,
  type DeferredPersonMemorySourceInput,
  type MemoryPeopleDeferredCapturePort,
  type MemoryPeopleLegacyReadPort,
  type OwnerMessageSourceResult,
  deferredPersonMemoryReceiptSchema,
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
import { deferredOwnerRevision } from './people-deferred-read.js';

export async function dispatchPeopleAbstain(
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  value: unknown,
) {
  const request = peopleAbstainInputSchema.parse(value);
  const caller = await source.caller();
  if (caller.viewer.type !== 'cat') return { error: 'not_available' };
  await source.assertCurrent();
  if (request.writeOpportunityRef) return { error: 'write_opportunity_disposition_unavailable' };
  // Without a delivered ref the original callback records no terminal generation.
  return { status: 'recorded' };
}

export async function dispatchPeopleDefer(
  registry: Pick<EntityRegistryStore, 'resolveExactAlias'>,
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  read: Pick<MemoryPeopleLegacyReadPort, 'get' | 'members' | 'readProposalMessage'>,
  store: MemoryPeopleDeferredCapturePort,
  value: unknown,
  now = Date.now(),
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
  const origin = await readMessage({ messageId: triggerMessageId });
  if (origin.status !== 'ready' || origin.threadId !== threadId || origin.messageId !== triggerMessageId)
    return { error: 'invocation_origin_not_eligible' };
  if (request.writeOpportunityRef) return { error: 'write_opportunity_disposition_unavailable' };
  if (request.reentryReceipt) return { error: 'write_opportunity_reentry_receipt_unexpected' };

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
  const receipt = deferredPersonMemoryReceiptSchema.parse({
    receiptId, ownerUserId: userId, requesterCatId: viewer.catId, invocationId,
    originMessageRef: { kind: 'message', threadId, messageId: triggerMessageId },
    subject: request.subject, normalizedSubject, registryBinding, sourceCoordinates: bundle.coordinates,
    sourceBundleDigest: bundle.bundleDigest, dedupeHash: personMemoryDeltaFingerprint(registryBinding, bundle.coordinates),
    state: bundle.ready ? 'deferred' : 'awaiting_confirmation', retention: 'owner_controlled_no_ttl',
    createdAt: now, updatedAt: now,
  });
  await source.assertCurrent();
  const staged = stageDeferredCaptureResultSchema.parse(await store.stageDeferredCapture({
    clientRequestId: request.clientRequestId, receipt,
  }));
  if (staged.outcome === 'already_proposed') return { error: 'delta_already_proposed', proposalId: staged.proposalId };
  if (staged.outcome === 'conflict' || staged.receipt.ownerUserId !== userId) return { error: 'deferred_receipt_conflict' };
  const current = await captureSources();
  if ('error' in current || current.bundleDigest !== bundle.bundleDigest) {
    if (staged.outcome === 'created' && staged.receipt.receiptId === receiptId) {
      await source.assertCurrent();
      await store.abortDeferredCapture({
        clientRequestId: request.clientRequestId, receiptId, expectedRevision: deferredOwnerRevision(staged.receipt),
      });
    }
    return { error: 'source_drift' };
  }
  await source.assertCurrent();
  return { receiptId: staged.receipt.receiptId, status: staged.receipt.state, deduped: staged.outcome !== 'created' };
}
