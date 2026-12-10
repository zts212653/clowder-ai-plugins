import {
  deferredPersonMemoryReceiptSchema,
  type DeferredPersonMemoryReceipt,
  type OwnerMessageSourceResult,
  type PeopleProposeInput,
  type PersonIdentityDraft,
  type PersonMemoryResolvedSourceBundle,
} from '@clowder-ai/plugin-memory-contract/people';
import { proposalPersonMemoryDeltaFingerprint } from './person-memory-delta-lineage.js';
import { explicitlyConfirmsAccuracy, ownerMessageTextProof } from './person-memory-owner-source-provenance.js';

const normalizeSubject = (value: string) => value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();

type ReadMessage = (input: { messageId: string }) => Promise<OwnerMessageSourceResult>;

export async function matchesDeferredProposalSources(
  receipt: DeferredPersonMemoryReceipt,
  person: PersonIdentityDraft,
  targetPersonId: PeopleProposeInput['targetPersonId'],
  bundle: PersonMemoryResolvedSourceBundle,
  readMessage: ReadMessage,
): Promise<boolean> {
  const { registryBinding, normalizedSubject, originMessageRef, sourceCoordinates } = receipt;
  if (!registryBinding || !normalizedSubject || !originMessageRef || !sourceCoordinates) return false;
  if (![person.displayName, ...person.privateAliases].map(normalizeSubject).includes(normalizedSubject)) return false;
  if (registryBinding.kind === 'registered_person' ? registryBinding.ref !== targetPersonId
    : person.workspaceEntityLink?.entityRef !== registryBinding.ref) return false;
  if (proposalPersonMemoryDeltaFingerprint({ targetPersonId, person, sourceBundle: bundle }) !== receipt.dedupeHash)
    return false;
  const expected = sourceCoordinates.map((coordinate) => {
    const base = [coordinate.sourceRef.threadId, coordinate.sourceRef.messageId, coordinate.resolvedDigest];
    return (coordinate.kind === 'message' ? ['message', ...base] : [
      'attachment', ...base, coordinate.attachmentLocator.surface, coordinate.attachmentLocator.index,
    ]).join('\0');
  }).sort();
  const actual = bundle.sources.map((item) => {
    if (item.kind !== 'message_text' && item.kind !== 'message_attachment') return null;
    const base = [item.sourceRef.threadId, item.sourceRef.messageId, item.resolvedDigest];
    return (item.kind === 'message_text' ? ['message', ...base] : [
      'attachment', ...base, item.attachmentLocator.surface, item.attachmentLocator.index,
    ]).join('\0');
  });
  if (actual.includes(null) || JSON.stringify(expected) !== JSON.stringify(actual.sort())) return false;
  const origin = await readMessage({ messageId: originMessageRef.messageId });
  if (origin.status !== 'ready' || origin.threadId !== originMessageRef.threadId || origin.messageId !== originMessageRef.messageId)
    return false;
  for (const coordinate of sourceCoordinates) {
    if (coordinate.kind !== 'message_attachment' || !coordinate.confirmationSourceRef) continue;
    const confirmation = coordinate.confirmationSourceRef;
    const source = await readMessage({ messageId: confirmation.messageId });
    if (source.status !== 'ready' || source.threadId !== confirmation.threadId || source.messageId !== confirmation.messageId ||
      !explicitlyConfirmsAccuracy(ownerMessageTextProof(source).segments)) return false;
  }
  return true;
}

export function terminalDeferredProposalReceipt(receipt: DeferredPersonMemoryReceipt, proposalId: string, presentedAt: number) {
  return deferredPersonMemoryReceiptSchema.parse({
    receiptId: receipt.receiptId, ownerUserId: receipt.ownerUserId, requesterCatId: receipt.requesterCatId,
    dedupeHash: receipt.dedupeHash, state: 'proposed', proposalId, retention: receipt.retention,
    createdAt: receipt.createdAt, updatedAt: presentedAt,
  });
}
