import assert from 'node:assert/strict';
import test from 'node:test';

import { memoryPeopleLegacyTransitionRequestSchema, peopleDecisionCommitSchema, peopleDecisionKeySchema, peopleProposalDecideResultSchema, type PeopleDecisionKey } from '@clowder-ai/plugin-memory-contract/people';
import { dispatchPeopleProposalTransition } from '../dist/operations/people-write.js';

test('F276 pending transitions compare and preserve the raw legacy candidate and never resurrect a terminal decision', async () => {
  const candidateId = 'person_candidate_transition';
  let caller = 'owner';
  let raw = JSON.stringify({
    ownerUserId: 'owner', candidateId, state: 'pending_approval', remainingDraftIds: [],
    publication: { state: 'anchored', envelope: { approvalCardRef: { messageId: 'card', threadId: 'thread' } } },
    personDraft: { displayName: 'Person' }, sourceBundle: { version: 1 }, deferredReceiptClaimId: 'claim',
    deferredReceiptProcessorInvocationId: 'processor', lineageUnknownToDispatch: { preserved: true },
  }, null, 2);
  let raced: 'materialized' | 'withdrawn' | undefined;
  let writes = 0;
  const scope = {
    async caller() { return { userId: caller, viewer: { type: 'user' as const }, invocationId: 'owner-write', threadId: '' }; },
    async assertCurrent() {},
  };
  const store = { async get() { return raw; } };
  const writer = { async transition(command: unknown) {
    writes++;
    const input = memoryPeopleLegacyTransitionRequestSchema.parse(command);
    assert.equal(input.expectedRaw, raw);
    if (raced) {
      raw = JSON.stringify({ ...JSON.parse(raw), state: raced });
      return 'conflict' as const;
    }
    raw = input.nextRaw;
    return 'applied' as const;
  } };
  const request = (action: string) => ({ action, proposalId: candidateId, decisionId: 'decision' });
  const dispatch = (action: string) => dispatchPeopleProposalTransition(scope, store, writer, request(action), 123)
    .then(peopleProposalDecideResultSchema.parse);
  caller = 'other';
  assert.deepEqual(await dispatch('not_now'), { error: 'not_available' });
  assert.equal(writes, 0);
  caller = 'owner';
  assert.deepEqual(await dispatch('not_now'), { proposalId: candidateId, status: 'not_now' });
  assert.equal(JSON.parse(raw).notNowAt, 123);
  assert.deepEqual(JSON.parse(raw).lineageUnknownToDispatch, { preserved: true });

  raced = 'materialized';
  assert.deepEqual(await dispatch('withdraw'), { error: 'decision_conflict' });
  assert.equal(JSON.parse(raw).state, 'materialized');

  raw = JSON.stringify({ ...JSON.parse(raw), state: 'pending_approval' });
  raced = 'withdrawn';
  assert.deepEqual(await dispatch('withdraw'), { proposalId: candidateId, status: 'withdrawn', deduped: true });
  assert.deepEqual(await dispatch('withdraw'), { proposalId: candidateId, status: 'withdrawn', deduped: true });
  assert.equal(writes, 3);

  raw = JSON.stringify({ ...JSON.parse(raw), state: 'pending_approval' });
  raced = undefined;
  assert.deepEqual(await dispatch('withdraw'), { proposalId: candidateId, status: 'withdrawn' });
  assert.equal(JSON.parse(raw).closedAt, 123);
  assert.equal('personDraft' in JSON.parse(raw), false);
  assert.equal('sourceBundle' in JSON.parse(raw), false);
  assert.equal('deferredReceiptProcessorInvocationId' in JSON.parse(raw), false);
  assert.deepEqual(JSON.parse(raw).lineageUnknownToDispatch, { preserved: true });
  assert.deepEqual(await dispatch('reject'), { error: 'unsupported_decision_action' });
});

test('F276 approval and undo carry typed family coordinates and preserve exact journal replay', async () => {
  const owner = 'owner:one';
  const proposalId = 'person_candidate_journal';
  const selectedDraftIds = ['person_draft_journal'];
  const source = { threadId: 'thread-owner', messageId: 'source-1', kind: 'message' };
  const key = (address: PeopleDecisionKey) => JSON.stringify(peopleDecisionKeySchema.parse(address));
  const values = new Map<string, string>();
  const indexes = new Map<string, string[]>();
  const candidateAddress = { family: 'candidate', id: proposalId } as const;
  const observed = new Set<string>();
  const original = JSON.stringify({
    ownerUserId: owner, requesterCatId: 'reviewer', candidateId: proposalId,
    state: 'pending_approval', publication: { state: 'anchored', opaqueLegacyProperty: true },
    sourceMessageRef: source, createdAt: 25, personDraft: { displayName: 'Atlas', privateAliases: ['Atlas'] },
    claimDrafts: [{
      draftId: selectedDraftIds[0], decision: 'pending', normalizedDraft: 'Works on reliability.',
      sourceRole: 'owner_explicit', evidenceExcerpt: 'Works on reliability.',
      payload: { kind: 'reported_fact', predicate: 'team', value: 'Reliability', assertedBy: 'owner' },
    }],
    remainingDraftIds: selectedDraftIds, legacyPendingOpaque: 'retained',
  }, null, 3);
  values.set(key(candidateAddress), original);
  let calls = 0;
  const dispatch = (input: unknown) => dispatchPeopleProposalTransition(
    { async caller() { return { userId: owner, viewer: { type: 'user' }, invocationId: 'owner-action', threadId: '' }; },
      async assertCurrent() {} },
    { async get() { return values.get(key(candidateAddress)) ?? null; } },
    {
      async transition() { throw new Error('Approval uses another fixed operation'); },
      async getDecisionValue(address) { return values.get(key(address)) ?? null; },
      async listDecisionValues(address) { return indexes.get(key(address)) ?? []; },
      async commitDecision(value) {
        calls++;
        const command = peopleDecisionCommitSchema.parse(value);
        assert.equal(command.expectedCandidateRaw, values.get(key(candidateAddress)));
        assert.deepEqual(command.keys[0], candidateAddress);
        assert.match(command.updatedCandidateRaw, /legacyPendingOpaque/);
        assert.equal(JSON.stringify(command.keys).includes('person-memory:'), false);
        if (command.kind === 'approve') {
          assert.equal(command.pendingScore, 25);
          assert.deepEqual(command.keys.slice(1, 3), [{ family: 'pending' }, { family: 'decision', id: proposalId, part: 'decision' }]);
          const sets = command.plan.mutations.filter((mutation) => mutation.op === 'sadd' && 'artifact' in mutation);
          assert.ok(sets.some((mutation) => 'artifact' in mutation && mutation.artifact.family === 'candidateOwner'));
          assert.ok(sets.some((mutation) => 'artifact' in mutation && mutation.artifact.family === 'decision'));
        } else {
          assert.equal(command.pendingAction, 'remove_pending');
          assert.deepEqual(command.keys.slice(1, 4), [
            { family: 'decision', id: proposalId, part: 'decision' },
            { family: 'undo', id: proposalId, part: 'undo' }, { family: 'pending' },
          ]);
        }
        for (const item of command.plan.mutations) {
          const coordinate = command.keys[item.keyIndex - 1]!;
          observed.add(coordinate.family + ':' + item.op);
          const indexed = key(coordinate);
          if (item.op === 'set') values.set(indexed, item.value);
          if (item.op === 'del') values.delete(indexed);
          if (item.op === 'zadd') indexes.set(indexed, [...new Set([...(indexes.get(indexed) ?? []), item.member])]);
          if (item.op === 'zrem') indexes.set(indexed, (indexes.get(indexed) ?? []).filter((id) => id !== item.member));
        }
        values.set(key(candidateAddress), command.updatedCandidateRaw);
        values.set(key(command.keys[2]!), JSON.stringify(command.receipt));
        return 'APPLIED:' + JSON.stringify(command.receipt);
      },
    }, input, 456,
  ).then(peopleProposalDecideResultSchema.parse);

  const approve = { action: 'approve', proposalId, decisionId: 'decision', selectedDraftIds };
  const approved = await dispatch(approve);
  assert.ok('status' in approved && approved.status === 'materialized');
  assert.ok(observed.has('claim:set'));
  assert.deepEqual(await dispatch(approve), { ...approved, deduped: true });
  const undo = { action: 'undo', proposalId, decisionId: 'decision', requestId: 'undo' };
  const withdrawn = await dispatch(undo);
  assert.ok('status' in withdrawn && withdrawn.status === 'withdrawn');
  assert.ok(observed.has('claim:del'));
  assert.deepEqual(await dispatch(undo), { ...withdrawn, deduped: true });
  assert.equal(calls, 2);
});
