import { randomBytes } from 'node:crypto';
import {
  buildHumanDispositionLedgerEntry,
  buildHumanDispositionLedgerReceipt,
  type CaptureCandidateId,
  type HumanDispositionFeedbackInput,
  type MemoryPeopleDispositionPort,
  type PeopleRejectCommit,
  peopleRejectCommitResultSchema,
  personMemorySuppressionTokenSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import { PersonMemoryDispositionClosureReader } from './PersonMemoryDispositionClosure.js';
import { parseStoredCandidate, type StoredPersonMemoryCandidate } from './person-memory-decision-types.js';
import {
  personMemoryDispositionDecisionReceiptLocatorSchema,
  personMemoryDispositionLineageBindingSchema,
  personMemoryDispositionLineageHandleLocatorSchema,
  personMemoryProposalDispositionDecisionReceiptLocatorSchema,
  personMemoryProposalDispositionLineageBindingSchema,
  personMemoryProposalDispositionLineageHandleLocatorSchema,
} from './person-memory-disposition-records.js';
import { normalizePrivateAlias, PersonMemoryKeys } from './person-memory-keys.js';

interface RejectInput {
  userId: string;
  proposalId: CaptureCandidateId;
  decisionId: string;
  decidedAt: number;
  feedback?: HumanDispositionFeedbackInput;
}

export async function rejectPersonMemoryCandidate(
  store: MemoryPeopleDispositionPort,
  readCandidate: (proposalId: CaptureCandidateId) => Promise<string | null>,
  assertCurrent: () => Promise<void>,
  { userId, proposalId, decisionId, decidedAt, feedback }: RejectInput,
) {
  const resolver = new PersonMemoryDispositionClosureReader({
    readCandidate,
    checkCandidateMembership: (request) => store.checkDispositionCandidate(request),
    readLineageBinding: (rootProposalId) => store.readDispositionBinding({ rootProposalId }),
    readLineageLocator: (handle) => store.readDispositionLocator({ handle }),
  });
  const missing = { error: 'not_available' as const };
  const conflict = { error: 'decision_conflict' as const };
  const invariant = { error: 'disposition_invariant_failure' as const };
  const unmigrated = { error: 'legacy_disposition_unmigrated' as const };

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const expectedCandidateRaw = await readCandidate(proposalId);
    const candidate = parseStoredCandidate(expectedCandidateRaw);
    if (!expectedCandidateRaw || !candidate || candidate.ownerUserId !== userId || candidate.candidateId !== proposalId)
      return missing;
    const closure = await resolver.read(userId, candidate);
    if (closure.status === 'unknown') return invariant;
    const rejectable = candidate.state === 'pending_approval' || candidate.state === 'not_now' || candidate.state === 'partially_materialized';
    const replay = candidate.state === 'rejected' && candidate.humanDispositionLedgerEntry !== undefined;

    const {
      personDraft, relationshipDraft: _relationshipDraft, interactionDraft: _interactionDraft,
      sourceBundle: _sourceBundle, ...preserved
    } = candidate;
    const updated: StoredPersonMemoryCandidate = {
      ...preserved, state: 'rejected', claimDrafts: [], remainingDraftIds: [], latestDecisionId: decisionId,
    };
    if (feedback) updated.latestHumanDisposition = feedback;
    else delete updated.latestHumanDisposition;
    const subjectRefs = personDraft
      ? [...new Set([personDraft.displayName, ...personDraft.privateAliases].map(normalizePrivateAlias).filter(Boolean))]
      : [];
    const newSuppression = (subjectRefs.length > 0 && rejectable) ? personMemorySuppressionTokenSchema.parse({
      tokenId: 'person_suppression_' + proposalId.replace(/^person_candidate_/, ''),
      ownerUserId: userId, candidateId: proposalId, subjectRefs, createdAt: decidedAt,
    }) : undefined;
    const requestBase = { proposalId, expectedCandidateRaw, decisionId, decidedAt, ...(feedback ? { feedback } : {}) };
    let mutation: PeopleRejectCommit;
    if (closure.status === 'unbound_or_mixed_forget_dependency') {
      if (rejectable && !newSuppression) return conflict;
      const personId = rejectable ? candidate.materializedPersonId ?? candidate.targetPersonId : undefined;
      mutation = {
        kind: 'legacy', ...requestBase, updatedCandidateRaw: JSON.stringify(updated),
        ...(newSuppression ? { suppression: newSuppression } : {}),
        ...(personId ? { personId } : {}),
      };
    } else {
      if (closure.status === 'proposal_purge_eligible' && !rejectable && candidate.state !== 'rejected') return conflict;
      if (closure.status === 'proposal_purge_eligible' && candidate.state === 'rejected' && !replay) return unmigrated;
      const personBinding = closure.status === 'eligible' ? await resolver.loadBinding(closure) : null;
      if (closure.status === 'eligible' && !personBinding) return candidate.state === 'rejected' ? unmigrated : invariant;
      const proposalBinding = closure.status === 'proposal_purge_eligible' && replay ? await resolver.loadProposalBinding(closure) : null;
      if (closure.status === 'proposal_purge_eligible' && replay && !proposalBinding) return invariant;
      const existingBinding = personBinding ?? proposalBinding;
      if (existingBinding && (candidate.dispositionLineageBindingKey !== closure.bindingKey ||
        existingBinding.currentCandidateId !== proposalId)) return invariant;

      const rootProposalId = closure.root.candidateId;
      const mint = (suffix: string) => 'f281_' + suffix + '_' + randomBytes(32).toString('base64url');
      const binding = existingBinding ?? personMemoryProposalDispositionLineageBindingSchema.parse({
        version: 1, ownerUserId: userId, purgeScope: 'exact_proposal', rootCandidateId: rootProposalId,
        currentCandidateId: proposalId, opaqueLineageHandle: mint('lineage'), currentOpaqueProposalHandle: mint('proposal'),
        currentOpaqueSupersessionHandle: mint('supersession'),
      });
      const previousEntry = replay ? candidate.humanDispositionLedgerEntry : undefined;
      if (replay && (!binding.latestDecisionReceiptHandle || previousEntry?.episode.proposalId !== binding.currentOpaqueProposalHandle ||
        previousEntry.episode.subjectRef !== binding.opaqueLineageHandle)) return invariant;
      const receiptHandle = replay ? binding.latestDecisionReceiptHandle! : mint('receipt');
      const entry = previousEntry ?? buildHumanDispositionLedgerEntry(feedback, {
        interactionKind: 'person_memory_proposal', subjectRef: binding.opaqueLineageHandle,
        proposalId: binding.currentOpaqueProposalHandle, decision: 'rejected', producerCatId: candidate.requesterCatId,
        ownerUserId: userId, decidedAt, scope: { kind: 'proposal_lineage', rootProposalId: binding.opaqueLineageHandle },
        expiry: { kind: 'none' }, invalidator: { kind: 'source_superseded', supersessionKey: binding.currentOpaqueSupersessionHandle },
        sourceRef: receiptHandle,
      });
      let suppression = newSuppression;
      if (replay) {
        try {
          const raw = await store.readDispositionSuppression({ proposalId });
          suppression = raw ? personMemorySuppressionTokenSchema.parse(JSON.parse(raw)) : undefined;
        } catch {
          return invariant;
        }
      }
      if (!suppression?.subjectRefs.length) return invariant;

      updated.dispositionLineageBindingKey = closure.bindingKey;
      updated.humanDispositionLedgerEntry = entry;
      const fields = {
        ...requestBase, updatedCandidateRaw: JSON.stringify(replay ? candidate : updated), rootProposalId, suppression,
        previousBindingRaw: JSON.stringify(binding), receipt: buildHumanDispositionLedgerReceipt(entry),
      };
      const locator = { bindingKey: closure.bindingKey };
      const candidateKey = PersonMemoryKeys.candidate(userId, proposalId);
      if (closure.status === 'eligible') {
        const personId = closure.closurePersonId;
        const location = { ...locator, closurePersonId: personId };
        mutation = {
          ...fields, kind: 'person_lineage', personId,
          members: closure.chain.map((item) => ({
            proposalId: item.candidateId, membership: item.materializedPersonId ? 'materialized' : 'target',
          })),
          updatedBindingRaw: JSON.stringify(personMemoryDispositionLineageBindingSchema.parse({
            ...binding, latestDecisionReceiptHandle: receiptHandle,
          })),
          lineageLocatorRaw: JSON.stringify(personMemoryDispositionLineageHandleLocatorSchema.parse(location)),
          decisionLocatorRaw: JSON.stringify(personMemoryDispositionDecisionReceiptLocatorSchema.parse({ ...location, candidateKey })),
        };
      } else {
        const location = { ...locator, purgeScope: 'exact_proposal' as const, rootCandidateId: rootProposalId };
        mutation = {
          ...fields, kind: 'proposal_lineage',
          updatedBindingRaw: JSON.stringify(personMemoryProposalDispositionLineageBindingSchema.parse({
            ...binding, latestDecisionReceiptHandle: receiptHandle,
          })),
          lineageLocatorRaw: JSON.stringify(personMemoryProposalDispositionLineageHandleLocatorSchema.parse(location)),
          decisionLocatorRaw: JSON.stringify(personMemoryProposalDispositionDecisionReceiptLocatorSchema.parse({ ...location, candidateKey })),
        };
      }
    }

    await assertCurrent();
    const result = peopleRejectCommitResultSchema.parse(await store.commitRejection(mutation));
    await assertCurrent();
    switch (result) {
      case 'UPDATED': return { proposalId, status: 'rejected' as const };
      case 'REPLAYED': return { proposalId, status: 'rejected' as const, deduped: true as const };
      case 'NOT_AVAILABLE': return missing;
      case 'CONFLICT': return conflict;
      case 'LEGACY_UNMIGRATED': return unmigrated;
      case 'INVARIANT_FAILURE':
      case 'BINDING_CONFLICT': return invariant;
      case 'SNAPSHOT_CONFLICT':
      case 'DECISION_RECEIPT_COLLISION':
      case 'LINEAGE_HANDLE_COLLISION': continue;
    }
  }
  return conflict;
}
