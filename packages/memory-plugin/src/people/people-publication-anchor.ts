import { randomBytes } from 'node:crypto';
import type {
  MemoryPeopleLegacyReadPort,
  MemoryPeoplePublicationPort,
  PeoplePublicationAnchorMutation,
} from '@clowder-ai/plugin-memory-contract/people';
import { PersonMemoryDispositionClosureReader } from './PersonMemoryDispositionClosure.js';
import { candidateRepresentsPerson } from './person-memory-candidate-identity.js';
import { parseStoredCandidate, type StoredPersonMemoryCandidate } from './person-memory-decision-types.js';
import {
  personMemoryDispositionLineageBindingSchema,
  personMemoryDispositionLineageHandleLocatorSchema,
} from './person-memory-disposition-records.js';

type AnchorPlan =
  | { status: 'invalid' }
  | { status: 'ready'; candidate: StoredPersonMemoryCandidate; mutation?: PeoplePublicationAnchorMutation };

export async function planPeoplePublicationAnchor(
  store: Pick<MemoryPeopleLegacyReadPort, 'get'>,
  ingress: MemoryPeoplePublicationPort,
  staged: StoredPersonMemoryCandidate,
  anchored: StoredPersonMemoryCandidate,
  presentedAt: number,
): Promise<AnchorPlan> {
  if (!staged.targetPersonId && !staged.replacesProposalId) return { status: 'ready', candidate: anchored };
  const readCandidate = (id: string) => store.get({ family: 'candidate', id });
  const { checkDispositionCandidate, readDispositionBinding, readDispositionLocator } = ingress;
  if (!checkDispositionCandidate || !readDispositionBinding || !readDispositionLocator) return { status: 'invalid' };
  const resolver = new PersonMemoryDispositionClosureReader({
    readCandidate,
    checkCandidateMembership: (input) => checkDispositionCandidate(input),
    readLineageBinding: (rootProposalId) => readDispositionBinding({ rootProposalId }),
    readLineageLocator: (handle) => readDispositionLocator({ handle }),
  });
  const closure = await resolver.read(staged.ownerUserId, staged);
  if (closure.status === 'unknown') return { status: 'invalid' };

  let replacement;
  if (staged.replacesProposalId) {
    const expectedOriginalRaw = await readCandidate(staged.replacesProposalId);
    const original = parseStoredCandidate(expectedOriginalRaw);
    if (!expectedOriginalRaw || !original || original.ownerUserId !== staged.ownerUserId ||
      original.candidateId !== staged.replacesProposalId ||
      original.candidateId === staged.candidateId || original.publication.state !== 'anchored' ||
      (original.state !== 'pending_approval' && original.state !== 'not_now') ||
      !staged.personDraft || !candidateRepresentsPerson(original, staged.personDraft)) return { status: 'invalid' };
    const {
      personDraft: _personDraft, relationshipDraft: _relationshipDraft, interactionDraft: _interactionDraft,
      sourceBundle: _sourceBundle, ...preserved
    } = original;
    const withdrawn: StoredPersonMemoryCandidate = {
      ...preserved, state: 'withdrawn', claimDrafts: [], remainingDraftIds: [],
      replacedByProposalId: staged.candidateId, closedAt: presentedAt,
    };
    replacement = {
      original, expectedOriginalRaw, originalProposalId: original.candidateId,
      withdrawnOriginalRaw: JSON.stringify(withdrawn),
    };
  }

  if (closure.status !== 'eligible') {
    if (!replacement) return { status: 'ready', candidate: anchored };
    const { original: _original, ...values } = replacement;
    return { status: 'ready', candidate: anchored, mutation: { kind: 'replacement', ...values } };
  }
  const mint = (suffix: string) => 'f281_' + suffix + '_' + randomBytes(32).toString('base64url');
  const personId = closure.closurePersonId;
  const rootProposalId = closure.root.candidateId;
  const scopedCandidate = { ...anchored, dispositionLineageBindingKey: closure.bindingKey };
  const locatorRaw = JSON.stringify(personMemoryDispositionLineageHandleLocatorSchema.parse({
    bindingKey: closure.bindingKey, closurePersonId: personId,
  }));
  if (!replacement) {
    const binding = personMemoryDispositionLineageBindingSchema.parse({
      version: 1, ownerUserId: staged.ownerUserId, closurePersonId: personId, rootCandidateId: rootProposalId,
      currentCandidateId: staged.candidateId, opaqueLineageHandle: mint('lineage'),
      currentOpaqueProposalHandle: mint('proposal'), currentOpaqueSupersessionHandle: mint('supersession'),
    });
    return { status: 'ready', candidate: scopedCandidate, mutation: {
      kind: 'person_lineage_root', personId, rootProposalId, opaqueLineageHandle: binding.opaqueLineageHandle,
      locatorRaw, bindingRaw: JSON.stringify(binding),
    } };
  }

  const { original, ...values } = replacement;
  const priorBinding = await resolver.loadBinding(closure);
  if (priorBinding?.currentCandidateId !== original.candidateId || original.dispositionLineageBindingKey !== closure.bindingKey)
    return { status: 'invalid' };
  const binding = personMemoryDispositionLineageBindingSchema.parse({
    ...priorBinding, currentCandidateId: staged.candidateId,
    currentOpaqueProposalHandle: mint('proposal'), currentOpaqueSupersessionHandle: mint('supersession'),
    latestDecisionReceiptHandle: undefined,
  });
  return { status: 'ready', candidate: scopedCandidate, mutation: {
    kind: 'person_lineage_replacement', ...values, personId, rootProposalId,
    opaqueLineageHandle: binding.opaqueLineageHandle, locatorRaw,
    previousBindingRaw: JSON.stringify(priorBinding), bindingRaw: JSON.stringify(binding),
  } };
}
