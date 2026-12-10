import type { PersonIdentity } from '@clowder-ai/plugin-memory-contract/people';
import type { LegacyPersonRead } from './legacy-person-read.js';
import type { StoredPersonMemoryCandidate } from './stored-person-candidate.js';

type PersonProposalStore = Pick<LegacyPersonRead, 'getCandidateForOwner' | 'listCandidateIdsForPerson'>;

function targetsPerson(candidate: StoredPersonMemoryCandidate, personId: string): boolean {
  return candidate.targetPersonId === personId || candidate.materializedPersonId === personId;
}

function approvalCardRef(candidate: StoredPersonMemoryCandidate) {
  const card = candidate.publication.state === 'anchored' ? candidate.publication.envelope.approvalCardRef : undefined;
  return card?.threadId ? { messageId: card.messageId, threadId: card.threadId } : undefined;
}

function projectCandidate(
  candidate: StoredPersonMemoryCandidate & Required<Pick<StoredPersonMemoryCandidate, 'requesterCatId' | 'sourceMessageRef' | 'createdAt'>>,
  fallbackDisplayName: string,
) {
  const cardRef = approvalCardRef(candidate);
  return {
    proposalId: candidate.candidateId,
    status: candidate.state === 'staged' ? 'pending_approval' : candidate.state,
    displayName: candidate.personDraft?.displayName ?? fallbackDisplayName,
    remainingDraftIds: [...candidate.remainingDraftIds],
    sourceCatId: candidate.requesterCatId,
    sourceThreadId: candidate.sourceMessageRef.threadId,
    createdAt: candidate.createdAt,
    decisionEndpointBase: '/api/person-memory-proposals',
    approvalState: 'anchored' as const,
    ...(cardRef ? { approvalCardRef: cardRef } : {}),
    ...(candidate.replacesProposalId ? { replacesProposalId: candidate.replacesProposalId } : {}),
  };
}

export async function readPersonMemoryProposals(
  store: PersonProposalStore,
  ownerUserId: string,
  person: PersonIdentity,
  limit: number,
) {
  const candidateIds = await store.listCandidateIdsForPerson(ownerUserId, person.personId);
  const candidates = await Promise.all(
    candidateIds.map((candidateId) => store.getCandidateForOwner(ownerUserId, candidateId)),
  );
  const matching = candidates
    .filter(
      (candidate): candidate is Parameters<typeof projectCandidate>[0] =>
        candidate !== null &&
        candidate.ownerUserId === ownerUserId &&
        candidate.requesterCatId !== undefined && candidate.sourceMessageRef !== undefined && candidate.createdAt !== undefined &&
        candidate.state !== 'staged' &&
        candidate.publication.state === 'anchored' &&
        targetsPerson(candidate, person.personId),
    )
    .sort((left, right) => right.createdAt - left.createdAt || left.candidateId.localeCompare(right.candidateId));
  return {
    proposals: matching.slice(0, limit).map((candidate) => projectCandidate(candidate, person.displayName)),
    truncated: matching.length > limit,
  };
}
