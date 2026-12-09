import assert from 'node:assert/strict';
import test from 'node:test';
import { type MemoryPeoplePublicationPort, peoplePublicationAnchorMutationSchema } from '@clowder-ai/plugin-memory-contract/people';
import { planPeoplePublicationAnchor } from '../src/people/people-publication-anchor.js';
import { parseStoredCandidate } from '../src/people/person-memory-decision-types.js';
import { PersonMemoryKeys } from '../src/people/person-memory-keys.js';

test('F276 target and replacement preserve the original person lineage and close the replaced proposal', async () => {
  const owner = 'owner-fixture';
  const personId = 'person_fixture';
  const proposalId = 'person_candidate_original';
  const replacementId = 'person_candidate_replacement';
  const bindingKey = PersonMemoryKeys.dispositionLineageBinding(owner, proposalId);
  const candidateTemplate = {
    ownerUserId: owner, requesterCatId: 'reviewer', targetPersonId: personId, createdAt: 1,
    sourceMessageRef: { kind: 'message', threadId: 'thread', messageId: 'source' },
    personDraft: { displayName: 'Atlas', privateAliases: ['Atlas'] }, claimDrafts: [], remainingDraftIds: [],
    state: 'staged', publication: { state: 'staged', stagedAt: 1 }, oldOpaque: 'retained',
  };
  const current = parseStoredCandidate(JSON.stringify({ ...candidateTemplate, candidateId: proposalId }))!;
  const anchoredRoot = parseStoredCandidate(JSON.stringify({
    ...candidateTemplate, candidateId: proposalId, state: 'pending_approval', publication: { state: 'anchored' }, presentedAt: 2,
  }))!;
  const values = new Map<string, string>();
  const store = {
    async get({ family, id }: { family: string; id: string }) {
      assert.equal(family, 'candidate');
      return values.get(id) ?? null;
    },
  };
  let binding: string | null = null;
  let locator: string | null = null;
  let hasMembership = true;
  const ingress: MemoryPeoplePublicationPort = {
    async ownerDisplayName() { return 'Owner'; },
    async prepareApprovalWitness() { throw new Error('anchor plan never prepares a card'); },
    async finishApprovalWitness() { throw new Error('anchor plan never sends fanout'); },
    async checkDispositionCandidate({ personId: requested, membership }) {
      assert.equal(requested, personId);
      assert.equal(membership, 'target');
      return hasMembership;
    },
    async readDispositionBinding({ rootProposalId }) {
      assert.equal(rootProposalId, proposalId);
      return binding;
    },
    async readDispositionLocator() { return locator; },
  };

  const root = await planPeoplePublicationAnchor(store, ingress, current, anchoredRoot, 2);
  assert.ok(root.status === 'ready' && root.mutation?.kind === 'person_lineage_root');
  peoplePublicationAnchorMutationSchema.parse(root.mutation);
  assert.equal(root.candidate.dispositionLineageBindingKey, bindingKey);
  values.set(proposalId, JSON.stringify(root.candidate));
  binding = root.mutation.bindingRaw;
  locator = root.mutation.locatorRaw;
  const originalBinding = JSON.parse(binding);

  const replacement = parseStoredCandidate(JSON.stringify({
    ...candidateTemplate, candidateId: replacementId, replacesProposalId: proposalId,
  }))!;
  const expected = { ...replacement, state: 'pending_approval' as const, publication: { state: 'anchored' as const }, presentedAt: 3 };
  const planned = await planPeoplePublicationAnchor(store, ingress, replacement, expected, 3);
  assert.ok(planned.status === 'ready' && planned.mutation?.kind === 'person_lineage_replacement');
  peoplePublicationAnchorMutationSchema.parse(planned.mutation);
  assert.equal(planned.candidate.dispositionLineageBindingKey, bindingKey);
  assert.equal(planned.mutation.previousBindingRaw, binding);
  const updatedBinding = JSON.parse(planned.mutation.bindingRaw);
  assert.equal(updatedBinding.opaqueLineageHandle, originalBinding.opaqueLineageHandle);
  assert.notEqual(updatedBinding.currentOpaqueProposalHandle, originalBinding.currentOpaqueProposalHandle);
  assert.notEqual(updatedBinding.currentOpaqueSupersessionHandle, originalBinding.currentOpaqueSupersessionHandle);
  assert.equal(updatedBinding.currentCandidateId, replacementId);
  assert.equal(planned.mutation.expectedOriginalRaw, values.get(proposalId));
  const withdrawn = JSON.parse(planned.mutation.withdrawnOriginalRaw);
  assert.equal(withdrawn.state, 'withdrawn');
  assert.equal(withdrawn.replacedByProposalId, replacementId);
  assert.equal(withdrawn.personDraft, undefined);
  assert.equal(withdrawn.oldOpaque, 'retained');

  locator = null;
  assert.deepEqual(await planPeoplePublicationAnchor(store, ingress, replacement, expected, 3), { status: 'invalid' });
  hasMembership = false;
  const mixed = await planPeoplePublicationAnchor(store, ingress, replacement, expected, 3);
  assert.ok(mixed.status === 'ready' && mixed.mutation?.kind === 'replacement');
  assert.equal(mixed.candidate.dispositionLineageBindingKey, undefined);
  values.delete(proposalId);
  assert.deepEqual(await planPeoplePublicationAnchor(store, ingress, replacement, expected, 3), { status: 'invalid' });
});
