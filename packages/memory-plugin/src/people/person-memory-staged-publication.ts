import {
  type DeferredPersonMemoryReceipt,
  type MemoryPeopleLegacyReadPort,
  type MemoryPeopleLegacyWritePort,
  type MemoryPeoplePublicationPort,
  type PeopleProposalCard,
  peopleApprovalEnvelopeSchema,
  peoplePrepareApprovalWitnessResultSchema,
  peoplePublicationMutationResultSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import type { MemoryHostPorts } from '../host-port.js';
import type { OpportunityError } from './person-memory-write-opportunity.js';
import { terminalDeferredProposalReceipt } from './people-publication-deferred.js';
import { planPeoplePublicationAnchor } from './people-publication-anchor.js';
import { parseStoredCandidate, type StoredPersonMemoryCandidate } from './person-memory-decision-types.js';

type PublicationResult =
  | { outcome: 'anchored'; messageId: string; replayed: boolean }
  | { outcome: 'opportunity_error'; failure: OpportunityError }
  | { outcome: 'source_drift' | 'delta_already_captured' | 'candidate_conflict' | 'not_available' | 'publication_unavailable' | 'deferred_receipt_transition_conflict' };

export async function publishStagedPersonCandidate(
  deps: {
    source: Pick<MemoryHostPorts['memorySource'], 'assertCurrent'>;
    read: Pick<MemoryPeopleLegacyReadPort, 'get'>;
    changePublication: NonNullable<MemoryPeopleLegacyWritePort['changePublication']>;
    ingress: MemoryPeoplePublicationPort;
  },
  input: {
    candidate: StoredPersonMemoryCandidate;
    priorRaw: string | null;
    cardBlock: PeopleProposalCard;
    cardThreadId: string;
    deferred?: DeferredPersonMemoryReceipt;
    revalidateSource(): Promise<boolean>;
    settleOpportunity?(): Promise<OpportunityError | null>;
    ownsOpportunity?: boolean;
    now(): number;
  },
): Promise<PublicationResult> {
  const { source, read, ingress } = deps;
  const { candidateId: proposalId, ownerUserId, requesterCatId, sourceMessageRef: originRef, createdAt } = input.candidate;
  const getRaw = () => read.get({ family: 'candidate', id: proposalId });
  const change = async (request: Parameters<typeof deps.changePublication>[0]) => {
    await source.assertCurrent();
    return peoplePublicationMutationResultSchema.parse(await deps.changePublication(request));
  };
  const expected = input.candidate;
  if (expected.writeOpportunityLineage && !input.settleOpportunity && !input.ownsOpportunity)
    return { outcome: 'not_available' };

  let fresh = false;
  let raw = input.priorRaw;
  if (!raw) {
    const candidateRaw = JSON.stringify(expected);
    const stage = await change({ kind: 'stage', proposalId, candidateRaw });
    if (stage === 'DELTA_CONFLICT') return { outcome: 'delta_already_captured' };
    if (stage === 'NOT_AVAILABLE') return { outcome: 'not_available' };
    if (stage !== 'STAGED' && stage !== 'EXISTS') return { outcome: 'candidate_conflict' };
    fresh = stage === 'STAGED';
    raw = await getRaw();
    if (!raw || (!fresh && raw !== candidateRaw)) return { outcome: 'candidate_conflict' };
  }
  const candidate = parseStoredCandidate(raw);
  if (!candidate || candidate.candidateId !== proposalId || candidate.ownerUserId !== ownerUserId ||
    candidate.requesterCatId !== requesterCatId || candidate.sourceMessageRef.threadId !== originRef.threadId ||
    candidate.sourceMessageRef.messageId !== originRef.messageId || candidate.createdAt !== createdAt ||
    JSON.stringify(candidate.writeOpportunityLineage) !== JSON.stringify(expected.writeOpportunityLineage))
    return { outcome: 'candidate_conflict' };

  if (!(await input.revalidateSource())) {
    if (fresh) await change({ kind: 'abort', proposalId, expectedCandidateRaw: raw });
    return { outcome: 'source_drift' };
  }

  if (input.settleOpportunity) {
    const failure = await input.settleOpportunity();
    if (failure) {
      if (fresh && (failure.error === 'write_opportunity_disposition_rejected' || failure.error === 'write_opportunity_generation_conflict'))
        await change({ kind: 'abort', proposalId, expectedCandidateRaw: raw });
      return { outcome: 'opportunity_error', failure };
    }
  }

  const checkEnvelope = (value: unknown) => {
    const envelope = peopleApprovalEnvelopeSchema.parse(value);
    if (envelope.canonicalProposalId !== proposalId || envelope.ownerUserId !== ownerUserId ||
      envelope.requesterCatId !== requesterCatId || envelope.createdAt !== createdAt ||
      envelope.originRef.threadId !== originRef.threadId || envelope.originRef.messageId !== originRef.messageId ||
      envelope.approvalCardRef.threadId !== input.cardThreadId)
      throw new Error('Approval witness does not match the admitted F276 candidate');
    return envelope;
  };
  const finish = async (envelope: ReturnType<typeof checkEnvelope>, replayed: boolean): Promise<PublicationResult> => {
    await ingress.finishApprovalWitness({ envelope }).catch(() => console.warn('[memory] F276 approval fanout unavailable'));
    return { outcome: 'anchored', messageId: envelope.approvalCardRef.messageId, replayed };
  };

  if (candidate.publication.state === 'anchored') {
    await source.assertCurrent();
    return finish(checkEnvelope(candidate.publication.envelope), true);
  }
  if (candidate.state !== 'staged' || candidate.publication.state !== 'staged') return { outcome: 'candidate_conflict' };
  await source.assertCurrent();
  const witness = peoplePrepareApprovalWitnessResultSchema.parse(await ingress.prepareApprovalWitness({
    proposalId, originRef, createdAt, cardBlock: input.cardBlock,
    cardContent:
      `提议将 ${candidate.personDraft?.displayName ?? '这位人物'} 写入你的私人关系记忆\n` +
      `人物记忆提案 ${proposalId}，现状用 cat_cafe_get_person_memory_proposal_status 查。`,
  }));
  if (witness.status === 'rejected_before_card') {
    await change({ kind: 'abort', proposalId, expectedCandidateRaw: raw });
    return { outcome: 'publication_unavailable' };
  }
  const envelope = checkEnvelope(witness.envelope);
  const presentedAt = input.now();
  const { deferredReceiptClaimId: claimId, deferredReceiptProcessorInvocationId: processorInvocationId, ...content } = candidate;
  const anchored: StoredPersonMemoryCandidate = {
    ...content, state: 'pending_approval', publication: { state: 'anchored', envelope }, presentedAt,
  };
  if (input.deferred) {
    const { registryBinding, receiptId, dedupeHash: fingerprint } = input.deferred;
    if (!registryBinding || candidate.deferredReceiptId !== receiptId || !claimId || !processorInvocationId ||
      candidate.deltaFingerprint !== fingerprint) return { outcome: 'publication_unavailable' };
    const result = await change({
      kind: 'anchor', proposalId, expectedCandidateRaw: raw, anchoredCandidateRaw: JSON.stringify(anchored), envelope,
      mutation: {
        kind: 'deferred', receiptId, claimId, processorInvocationId, fingerprint, registryBinding,
        terminalReceipt: terminalDeferredProposalReceipt(input.deferred, proposalId, presentedAt),
      },
    });
    if (result === 'ANCHORED') {
      await source.assertCurrent();
      return finish(envelope, !fresh);
    }
    return { outcome: 'deferred_receipt_transition_conflict' };
  }
  let result: ReturnType<typeof peoplePublicationMutationResultSchema.parse> = 'CONFLICT';
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const plan = await planPeoplePublicationAnchor(read, ingress, candidate, anchored, presentedAt);
    if (plan.status !== 'ready') return { outcome: 'publication_unavailable' };
    result = await change({
      kind: 'anchor', proposalId, expectedCandidateRaw: raw,
      anchoredCandidateRaw: JSON.stringify(plan.candidate), envelope,
      ...(plan.mutation ? { mutation: plan.mutation } : {}),
    });
    if (result !== 'LINEAGE_HANDLE_COLLISION' || plan.mutation?.kind !== 'person_lineage_root') break;
  }
  if (result !== 'ANCHORED') {
    if (result === 'CONFLICT') {
      const observed = parseStoredCandidate(await getRaw());
      if (observed?.publication.state === 'anchored' &&
        JSON.stringify(checkEnvelope(observed.publication.envelope)) === JSON.stringify(envelope)) {
        await source.assertCurrent();
        return finish(envelope, true);
      }
    }
    // Once the card is durable, retain the staged record for witness recovery on retry.
    return { outcome: 'publication_unavailable' };
  }
  await source.assertCurrent();
  return finish(envelope, !fresh);
}
