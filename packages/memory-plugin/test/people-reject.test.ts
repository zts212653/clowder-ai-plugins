import assert from 'node:assert/strict';
import test from 'node:test';
import { peopleProposalDecideResultSchema, peopleRejectCommitSchema } from '@clowder-ai/plugin-memory-contract/people';
import { dispatchPeopleProposalTransition } from '../dist/operations/people-write.js';
import { PersonMemoryKeys } from '../dist/people/person-memory-keys.js';

const owner = 'owner-one';
const personId = 'person_fixture';
const proposalId = 'person_candidate_reject_fixture';
const bindingKey = PersonMemoryKeys.dispositionLineageBinding(owner, proposalId);
const lineageHandle = 'f281_lineage_' + Buffer.alloc(32, 1).toString('base64url');

function fixture(mode: 'legacy' | 'person_lineage' | 'proposal_lineage') {
  let userId = owner;
  let raw = JSON.stringify({
    candidateId: proposalId, ownerUserId: owner, requesterCatId: 'cat-one', state: 'pending_approval',
    createdAt: 100, sourceMessageRef: { threadId: 'thread-one', messageId: 'message-one', kind: 'message' },
    publication: { state: 'anchored' }, personDraft: { displayName: 'Atlas', privateAliases: ['ＡＴＬＡＳ', 'AT'] },
    claimDrafts: [], remainingDraftIds: [], oldOpaque: 'keep',
    ...(mode !== 'proposal_lineage' ? { targetPersonId: personId } : {}),
    ...(mode === 'person_lineage' ? { dispositionLineageBindingKey: bindingKey } : {}),
  });
  let binding: string | null = mode === 'person_lineage' ? JSON.stringify({
    version: 1, ownerUserId: owner, closurePersonId: personId, rootCandidateId: proposalId,
    currentCandidateId: proposalId, opaqueLineageHandle: lineageHandle,
    currentOpaqueProposalHandle: 'f281_proposal_' + Buffer.alloc(32, 2).toString('base64url'),
    currentOpaqueSupersessionHandle: 'f281_supersession_' + Buffer.alloc(32, 3).toString('base64url'),
  }) : null;
  let locator: string | null = mode === 'person_lineage' ? JSON.stringify({ bindingKey, closurePersonId: personId }) : null;
  let suppression: string | null = null;
  let outcome: 'SNAPSHOT_CONFLICT' | 'INVARIANT_FAILURE' | undefined;
  let fenced = 0;
  const commits: ReturnType<typeof peopleRejectCommitSchema.parse>[] = [];

  async function dispatch(feedback: unknown = { reasonCode: 'bad_evidence' }, now = 500) {
    const value = await dispatchPeopleProposalTransition(
      { async caller() { return { userId, viewer: { type: 'user' }, threadId: '', invocationId: 'owner-write' }; },
        async assertCurrent() { fenced += 1; } },
      { async get() { return raw; } },
      {
        async transition() { throw new Error('reject should use the fixed disposition journal'); },
        async checkDispositionCandidate(current) {
          assert.deepEqual(current, { proposalId, personId, membership: 'target' });
          return mode === 'person_lineage';
        },
        async readDispositionBinding(current) { assert.deepEqual(current, { rootProposalId: proposalId }); return binding; },
        async readDispositionLocator(current) {
          assert.match(current.handle, /^f281_lineage_/);
          return locator;
        },
        async readDispositionSuppression(current) { assert.deepEqual(current, { proposalId }); return suppression; },
        async commitRejection(command) {
          const checked = peopleRejectCommitSchema.parse(command);
          commits.push(checked);
          assert.equal(checked.kind, mode);
          assert.equal(checked.expectedCandidateRaw, raw);
          if (outcome) {
            const result = outcome;
            outcome = undefined;
            return result;
          }
          if (JSON.parse(raw).state === 'rejected') {
            if (checked.kind !== 'legacy') assert.equal(checked.previousBindingRaw, binding);
            return 'REPLAYED';
          }
          assert.deepEqual(checked.suppression?.subjectRefs, ['atlas', 'at']);
          if (checked.kind !== 'legacy') {
            assert.match(checked.receipt.sourceRef, /^f281_receipt_/);
            assert.equal(JSON.parse(checked.lineageLocatorRaw).bindingKey, bindingKey);
            assert.equal(JSON.parse(checked.decisionLocatorRaw).candidateKey, PersonMemoryKeys.candidate(owner, proposalId));
            if (checked.kind === 'person_lineage') {
              assert.equal(checked.previousBindingRaw, binding);
              assert.deepEqual(checked.members, [{ proposalId, membership: 'target' }]);
            }
            binding = checked.updatedBindingRaw;
            locator = checked.lineageLocatorRaw;
          }
          if (checked.suppression) suppression = JSON.stringify(checked.suppression);
          raw = checked.updatedCandidateRaw;
          return 'UPDATED';
        },
      }, { action: 'reject', proposalId, decisionId: 'reject-1', feedback }, now,
    );
    return peopleProposalDecideResultSchema.parse(value);
  }
  return {
    dispatch, commits, current: () => JSON.parse(raw), fences: () => fenced,
    overrideOwner(value: string) { userId = value; },
    failOnce(value: typeof outcome) { outcome = value; },
    severLocator() { locator = null; },
  };
}

for (const mode of ['legacy', 'person_lineage', 'proposal_lineage'] as const) {
  test('F276 rejection preserves terminal and ledger replay for ' + mode, async () => {
    const cases = fixture(mode);
    assert.deepEqual(await cases.dispatch(), { proposalId, status: 'rejected' });
    const first = cases.current();
    assert.equal(first.oldOpaque, 'keep');
    assert.equal(first.personDraft, undefined);
    assert.equal(first.latestDecisionId, 'reject-1');
    assert.equal(first.humanDispositionLedgerEntry !== undefined, mode !== 'legacy');
    assert.deepEqual(await cases.dispatch({ reasonCode: 'bad_evidence' }, 501), {
      proposalId, status: 'rejected', deduped: true,
    });
    assert.deepEqual(cases.current(), first);
    assert.equal(cases.commits.length, 2);
    assert.ok(cases.fences() >= 6);
  });
}

test('F276 rejects invalid feedback, foreign owner, and severed lineage and retries only snapshot or opaque collisions', async () => {
  const cases = fixture('person_lineage');
  assert.deepEqual(await cases.dispatch({ reasonCode: 'unrecognized' }), { error: 'invalid_feedback', reason: 'invalid_input' });
  assert.deepEqual(await cases.dispatch({ reasonCode: 'not_now' }), { error: 'invalid_feedback', reason: 'reason_not_allowed' });
  cases.overrideOwner('other');
  assert.deepEqual(await cases.dispatch(), { error: 'not_available' });
  cases.overrideOwner(owner);
  cases.severLocator();
  assert.deepEqual(await cases.dispatch(), { error: 'disposition_invariant_failure' });
  assert.equal(cases.commits.length, 0);

  const raced = fixture('proposal_lineage');
  raced.failOnce('SNAPSHOT_CONFLICT');
  assert.deepEqual(await raced.dispatch(), { proposalId, status: 'rejected' });
  assert.equal(raced.commits.length, 2);
  const left = raced.commits[0];
  const right = raced.commits[1];
  assert.ok(left?.kind === 'proposal_lineage' && right?.kind === 'proposal_lineage');
  assert.notEqual(left.receipt.sourceRef, right.receipt.sourceRef);
});
