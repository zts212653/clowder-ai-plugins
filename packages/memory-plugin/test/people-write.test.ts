import assert from 'node:assert/strict';
import test from 'node:test';

import { memoryPeopleLegacyTransitionRequestSchema, peopleProposalDecideResultSchema } from '@clowder-ai/plugin-memory-contract/people';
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
