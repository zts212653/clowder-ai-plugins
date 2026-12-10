import {
  buildHumanDispositionLedgerReceipt,
  type HumanDispositionLedgerEntry,
  humanDispositionLedgerReceiptSchema,
  type PeopleDispositionCursor,
} from '@clowder-ai/plugin-memory-contract/people';
import { decodePeopleDecisionStorageKey } from './people-decision-storage.js';
import { encodePeopleStorageCoordinate } from './people-private-coordinate.js';
import type { createPrivatePeopleStore } from './people-private-store.js';
import { parseStoredCandidate } from './person-memory-decision-types.js';
import { parseDispositionDecisionReceiptLocator, parseProposalDispositionDecisionReceiptLocator } from './person-memory-disposition-records.js';
import { PersonMemoryDispositionClosureReader } from './PersonMemoryDispositionClosure.js';

type OwnerRead = ReturnType<ReturnType<typeof createPrivatePeopleStore>['forOwner']>;

export function createPrivatePeopleDispositionEntryRead(owner: string, access: OwnerRead) {
  const { checkDispositionCandidate, readDispositionBinding, readDispositionLocator } = access.write;
  const resolver = new PersonMemoryDispositionClosureReader({
    async readCandidate(id) { return access.get({ family: 'candidate', id }); },
    checkCandidateMembership: checkDispositionCandidate,
    readLineageBinding: (rootProposalId) => readDispositionBinding({ rootProposalId }),
    readLineageLocator: (handle) => readDispositionLocator({ handle }),
  });
  return async ({ sourceRef, decidedAt }: PeopleDispositionCursor, subject?: string): Promise<HumanDispositionLedgerEntry | null> => {
    try {
      const raw = access.get({ family: 'dispositionReceipt', id: sourceRef });
      const receipt = raw && humanDispositionLedgerReceiptSchema.parse(JSON.parse(raw));
      if (!receipt || receipt.sourceRef !== sourceRef || receipt.decidedAt !== decidedAt ||
        receipt.interactionKind !== 'person_memory_proposal' || (subject !== undefined && subject !== receipt.subjectRef) ||
        access.score({ family: 'dispositionEpisodes' }, sourceRef) !== decidedAt ||
        access.score({ family: 'dispositionSubject', id: receipt.subjectRef }, sourceRef) !== decidedAt)
        return null;
      const locatorRaw = access.get({ family: 'dispositionDecisionLocator', id: sourceRef });
      const person = parseDispositionDecisionReceiptLocator(locatorRaw);
      const proposal = parseProposalDispositionDecisionReceiptLocator(locatorRaw);
      const locator = person ?? proposal;
      if (!locator) return null;
      const key = decodePeopleDecisionStorageKey(owner, locator.candidateKey);
      if (key.family !== 'candidate') return null;
      const rawCandidate = access.get(key);
      const candidate = parseStoredCandidate(rawCandidate);
      const entry = candidate?.humanDispositionLedgerEntry;
      if (!candidate || candidate.ownerUserId !== owner || candidate.candidateId !== key.id ||
        candidate.dispositionLineageBindingKey !== locator.bindingKey || !entry ||
        entry.episode.ownerUserId !== owner ||
        JSON.stringify(buildHumanDispositionLedgerReceipt(entry)) !== JSON.stringify(receipt)) return null;
      const closure = await resolver.read(owner, candidate);
      if (closure.status !== 'eligible' && closure.status !== 'proposal_purge_eligible') return null;
      if (closure.bindingKey !== locator.bindingKey) return null;
      let binding;
      if (closure.status === 'eligible') {
        if (person?.closurePersonId !== closure.closurePersonId) return null;
        binding = await resolver.loadBinding(closure);
        if (!binding) return null;
        const artifacts = { family: 'personArtifacts', id: closure.closurePersonId } as const;
        const expected = [
          ...closure.chain.map(({ candidateId: id }) => ({ family: 'candidate', id })),
          { family: 'dispositionBinding', id: closure.root.candidateId },
          { family: 'dispositionLocator', id: binding.opaqueLineageHandle },
          { family: 'dispositionDecisionLocator', id: sourceRef },
        ];
        if (expected.some((coordinate) => access.score(artifacts, encodePeopleStorageCoordinate(coordinate)) === undefined)) return null;
      } else {
        if (proposal?.rootCandidateId !== closure.root.candidateId) return null;
        binding = await resolver.loadProposalBinding(closure);
      }
      return binding?.latestDecisionReceiptHandle === sourceRef && binding.currentCandidateId === candidate.candidateId &&
        binding.opaqueLineageHandle === receipt.subjectRef && entry.episode.proposalId === binding.currentOpaqueProposalHandle &&
        access.get(key) === rawCandidate &&
        access.get({ family: 'dispositionReceipt', id: sourceRef }) === raw
        ? entry : null;
    } catch {
      return null;
    }
  };
}
