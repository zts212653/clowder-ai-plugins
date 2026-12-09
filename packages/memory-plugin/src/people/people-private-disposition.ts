import { buildHumanDispositionLedgerReceipt, type PeoplePublicationAnchorMutation, type PeopleRejectCommit } from '@clowder-ai/plugin-memory-contract/people';
import { encodePeopleStorageCoordinate as address } from './people-private-coordinate.js';
import type { PrivatePeopleKey } from './people-private-store.js';
import { parseStoredCandidate, type StoredPersonMemoryCandidate } from './person-memory-decision-types.js';
import { parseDispositionLineageBinding } from './person-memory-disposition-records.js';
import { PersonMemoryKeys } from './person-memory-keys.js';

interface DispositionRows {
  get(key: PrivatePeopleKey): string | null;
  score(key: PrivatePeopleKey, member: string): number | null | undefined;
  ordered(key: PrivatePeopleKey): { member: string; score: number | null }[];
  writeValue(key: PrivatePeopleKey, value: string): void;
  addMember(key: PrivatePeopleKey, member: string, score: number | null): void;
  removeFrom(key: PrivatePeopleKey, member: string): void;
}

type PersonAnchor = Extract<PeoplePublicationAnchorMutation, { kind: 'person_lineage_root' | 'person_lineage_replacement' }>;
type PersonReject = Extract<PeopleRejectCommit, { kind: 'person_lineage' }>;
const candidateKey = (id: string) => ({ family: 'candidate', id }) as const;
const pending = { family: 'pending' } as const;
const settled = { family: 'settled' } as const;

export function createPrivatePeopleDisposition(owner: string, rows: DispositionRows) {
  const has = (key: PrivatePeopleKey, member: string) => rows.score(key, member) !== undefined;
  const artifactSet = (personId: string) => ({ family: 'personArtifacts', id: personId }) as const;
  const hasArtifact = (personId: string, key: PrivatePeopleKey) => has(artifactSet(personId), address(key));
  const addArtifact = (personId: string, key: PrivatePeopleKey) => rows.addMember(artifactSet(personId), address(key), null);
  const liveMember = (candidate: StoredPersonMemoryCandidate, personId: string) =>
    candidate.ownerUserId === owner &&
    (candidate.materializedPersonId ?? candidate.targetPersonId) === personId &&
    has({ family: candidate.materializedPersonId ? 'personCandidates' : 'targetCandidates', id: personId }, candidate.candidateId) &&
    hasArtifact(personId, candidateKey(candidate.candidateId));

  return {
    prepareAnchor(mutation: PersonAnchor, current: StoredPersonMemoryCandidate, next: StoredPersonMemoryCandidate) {
      const { personId, rootProposalId, opaqueLineageHandle, bindingRaw, locatorRaw } = mutation;
      const bindingKey = { family: 'dispositionBinding', id: rootProposalId } as const;
      const locatorKey = { family: 'dispositionLocator', id: opaqueLineageHandle } as const;
      const custodyKey = { family: 'dispositionCustody', id: rootProposalId } as const;
      const binding = parseDispositionLineageBinding(bindingRaw);
      const ref = PersonMemoryKeys.dispositionLineageBinding(owner, rootProposalId);
      if (!liveMember(current, personId) || next.dispositionLineageBindingKey !== ref ||
        !binding || binding.ownerUserId !== owner || binding.closurePersonId !== personId ||
        binding.rootCandidateId !== rootProposalId || binding.currentCandidateId !== next.candidateId ||
        binding.opaqueLineageHandle !== opaqueLineageHandle || binding.latestDecisionReceiptHandle) return 'CONFLICT';
      const priorBinding = rows.get(bindingKey);
      if (mutation.kind === 'person_lineage_root') {
        if (next.candidateId !== rootProposalId || current.replacesProposalId || priorBinding || rows.get(custodyKey)) return 'CONFLICT';
        if (rows.get(locatorKey)) return 'LINEAGE_HANDLE_COLLISION';
        return () => {
          rows.writeValue(bindingKey, bindingRaw);
          rows.writeValue(locatorKey, locatorRaw);
          rows.writeValue(custodyKey, opaqueLineageHandle);
          for (const key of [bindingKey, locatorKey, custodyKey]) addArtifact(personId, key);
        };
      }
      const { originalProposalId, expectedOriginalRaw, withdrawnOriginalRaw, previousBindingRaw } = mutation;
      const prior = parseDispositionLineageBinding(priorBinding);
      const original = candidateKey(originalProposalId);
      const originalRaw = rows.get(original);
      const originalRow = parseStoredCandidate(originalRaw);
      if (!prior || prior.ownerUserId !== owner || prior.closurePersonId !== personId ||
        prior.rootCandidateId !== rootProposalId || prior.currentCandidateId !== originalProposalId ||
        prior.opaqueLineageHandle !== opaqueLineageHandle || prior.latestDecisionReceiptHandle ||
        rows.get(custodyKey) !== opaqueLineageHandle || priorBinding !== previousBindingRaw ||
        rows.get(locatorKey) !== locatorRaw || !hasArtifact(personId, locatorKey) || !hasArtifact(personId, bindingKey) ||
        current.replacesProposalId !== originalProposalId || originalRaw !== expectedOriginalRaw || !originalRow ||
        !liveMember(originalRow, personId) || originalRow.dispositionLineageBindingKey !== ref ||
        originalRow.publication.state !== 'anchored' || (originalRow.state !== 'pending_approval' && originalRow.state !== 'not_now'))
        return 'CONFLICT';
      return () => {
        rows.writeValue(original, withdrawnOriginalRaw);
        rows.removeFrom(pending, originalProposalId);
        rows.addMember(settled, originalProposalId, typeof next.presentedAt === 'number' ? next.presentedAt : next.createdAt);
        rows.writeValue(bindingKey, bindingRaw);
      };
    },

    commitRejection(request: PersonReject, current: StoredPersonMemoryCandidate, next: StoredPersonMemoryCandidate) {
      const { proposalId, personId, rootProposalId, receipt, members } = request;
      if (rows.get({ family: 'forgetFence', id: personId })) return 'NOT_AVAILABLE';
      const bindingKey = { family: 'dispositionBinding', id: rootProposalId } as const;
      const locatorKey = { family: 'dispositionLocator', id: receipt.subjectRef } as const;
      const decisionLocator = { family: 'dispositionDecisionLocator', id: receipt.sourceRef } as const;
      const receiptKey = { family: 'dispositionReceipt', id: receipt.sourceRef } as const;
      const ownerIndex = { family: 'dispositionEpisodes' } as const;
      const subjectIndex = { family: 'dispositionSubject', id: receipt.subjectRef } as const;
      const raw = rows.get(bindingKey);
      const binding = parseDispositionLineageBinding(raw);
      const ref = PersonMemoryKeys.dispositionLineageBinding(owner, rootProposalId);
      if (!binding || binding.ownerUserId !== owner || binding.closurePersonId !== personId ||
        binding.rootCandidateId !== rootProposalId || binding.currentCandidateId !== proposalId ||
        binding.opaqueLineageHandle !== receipt.subjectRef || raw !== request.previousBindingRaw ||
        rows.get(locatorKey) !== request.lineageLocatorRaw || !hasArtifact(personId, bindingKey) || !hasArtifact(personId, locatorKey))
        return 'BINDING_CONFLICT';
      let id: string | undefined = proposalId;
      let successor: string | undefined;
      for (const member of members) {
        const row = member.proposalId === proposalId ? current : parseStoredCandidate(rows.get(candidateKey(member.proposalId)));
        if (member.proposalId !== id || !row || row.candidateId !== id ||
          (member.membership === 'materialized') !== Boolean(row.materializedPersonId) ||
          !liveMember(row, personId) || row.dispositionLineageBindingKey !== ref ||
          (successor && row.replacedByProposalId !== successor)) return 'BINDING_CONFLICT';
        successor = id;
        id = row.replacesProposalId;
      }
      if (successor !== rootProposalId || id) return 'BINDING_CONFLICT';
      const entry = next.humanDispositionLedgerEntry;
      if (!entry || entry.episode.ownerUserId !== owner || entry.episode.proposalId !== binding.currentOpaqueProposalHandle ||
        entry.episode.interactionKind !== 'person_memory_proposal' || entry.episode.decision !== 'rejected') return 'INVARIANT_FAILURE';
      const rawReceipt = JSON.stringify(buildHumanDispositionLedgerReceipt(entry));
      if (rawReceipt !== JSON.stringify(receipt)) return 'INVARIANT_FAILURE';
      if (current.state === 'rejected') {
        if (!current.humanDispositionLedgerEntry) return 'LEGACY_UNMIGRATED';
        const previous = current.latestHumanDisposition;
        const feedback = request.feedback;
        if (current.latestDecisionId !== request.decisionId || previous?.reasonCode !== feedback?.reasonCode ||
          (previous?.reasonCode === 'other' && feedback?.reasonCode === 'other' && previous.detail !== feedback.detail))
          return 'CONFLICT';
        return binding.latestDecisionReceiptHandle === receipt.sourceRef &&
          rows.get(decisionLocator) === request.decisionLocatorRaw && hasArtifact(personId, decisionLocator) &&
          rows.get(receiptKey) === rawReceipt && rows.score(ownerIndex, receipt.sourceRef) === receipt.decidedAt &&
          rows.score(subjectIndex, receipt.sourceRef) === receipt.decidedAt && rows.ordered(subjectIndex).length === 1
          ? 'REPLAYED' : 'INVARIANT_FAILURE';
      }
      if (current.publication.state !== 'anchored' ||
        (current.state !== 'pending_approval' && current.state !== 'not_now' && current.state !== 'partially_materialized'))
        return 'CONFLICT';
      if (rows.get({ family: 'dispositionCustody', id: rootProposalId }) !== binding.opaqueLineageHandle ||
        binding.latestDecisionReceiptHandle || rows.ordered(subjectIndex).length) return 'INVARIANT_FAILURE';
      if (rows.get(decisionLocator)) return 'DECISION_RECEIPT_COLLISION';
      if (rows.get(receiptKey) || has(ownerIndex, receipt.sourceRef)) return 'INVARIANT_FAILURE';
      rows.writeValue(bindingKey, JSON.stringify({ ...binding, latestDecisionReceiptHandle: receipt.sourceRef }));
      rows.writeValue(decisionLocator, request.decisionLocatorRaw);
      rows.writeValue(receiptKey, rawReceipt);
      rows.addMember(ownerIndex, receipt.sourceRef, receipt.decidedAt);
      rows.addMember(subjectIndex, receipt.sourceRef, receipt.decidedAt);
      addArtifact(personId, decisionLocator);
      addArtifact(personId, { family: 'suppression', id: proposalId });
      return 'UPDATED';
    },
  } as const;
}
