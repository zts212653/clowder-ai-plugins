import assert from 'node:assert/strict';
import test from 'node:test';
import {
  deferredPersonMemoryReceiptSchema,
  peopleDeferredActionResultSchema,
  peopleDeferredListResultSchema,
  ownerDeferredReceiptCommitSchema,
  type MemoryPeopleDeferredActionsPort,
} from '@clowder-ai/plugin-memory-contract/people';
import { dispatchPeopleOwnerDeferredAction } from '../src/operations/people-deferred-actions.js';
import { deferredOwnerRevision, dispatchPeopleDeferredList } from '../src/operations/people-deferred-read.js';

const owner = 'owner';
const receiptId = 'deferred_person_' + 'a'.repeat(32);
const requestId = 'owner-receipt-confirmation-' + 'a'.repeat(20);
const proposalId = 'person_candidate_from_deferred';
const record = {
  receiptId, ownerUserId: owner, requesterCatId: 'clerk', dedupeHash: 'a'.repeat(64),
  retention: 'owner_controlled_no_ttl', createdAt: 10, updatedAt: 20,
};
function scope() {
  return {
    async assertCurrent() {},
    async caller() {
      return { userId: owner, viewer: { type: 'user' as const }, privateOwnerAccess: true, threadId: '', invocationId: 'owner-ui' };
    },
  };
}

test('deferred Owner paging preserves scanned-window overshoot and authorized linked sections', async () => {
  const seenCursors: string[] = [];
  const proposed = deferredPersonMemoryReceiptSchema.parse({ ...record, state: 'proposed', proposalId });
  const withdrawn = deferredPersonMemoryReceiptSchema.parse({ ...record, receiptId: 'deferred_person_' + 'b'.repeat(32), state: 'withdrawn' });
  const result = peopleDeferredListResultSchema.parse(await dispatchPeopleDeferredList(scope(), {
    async scanOwnerDeferredReceipts({ cursor }) {
      seenCursors.push(cursor);
      return {
        nextCursor: '274',
        records: [proposed, withdrawn, { ...withdrawn, ownerUserId: 'foreign' }].map((item) => JSON.stringify(item)),
      };
    },
  }, {
    async get({ family, id }) {
      assert.equal(family, 'candidate');
      assert.equal(id, proposalId);
      return JSON.stringify({
        candidateId: proposalId, ownerUserId: owner, requesterCatId: 'clerk', state: 'pending_approval',
        createdAt: 10, publication: { state: 'anchored' }, sourceMessageRef: { kind: 'message', threadId: 'thread', messageId: 'origin' },
        claimDrafts: [], remainingDraftIds: [],
      });
    },
  }, { limit: 1 }));
  assert.deepEqual(seenCursors, ['0']);
  assert.ok('entries' in result);
  assert.equal(result.nextCursor, '274');
  assert.deepEqual(result.entries.map((entry) => [entry.receiptId, entry.state, entry.proposalSection, entry.revision]), [
    [proposed.receiptId, 'proposed', 'pending', deferredOwnerRevision(proposed)],
    [withdrawn.receiptId, 'withdrawn', undefined, deferredOwnerRevision(withdrawn)],
  ]);
});

test('confirmed deferred forget preserves durable recovery and never requests purge before proven invalidation', async () => {
  const initial = deferredPersonMemoryReceiptSchema.parse({
    ...record, state: 'withdrawn', writeOpportunityLineage: {
      reflexId: 'asr-person-memory', reflexVersion: 1, opportunityId: 'write_opp_' + 'b'.repeat(32),
      dedupeLineage: 'write_lineage_' + 'c'.repeat(32), generation: 1,
    },
  });
  let raw: string | null = JSON.stringify(initial);
  let failInvalidation = true;
  let invalidated = false;
  let timeline: string[] = [];
  const store: MemoryPeopleDeferredActionsPort = {
    async readOwnerDeferredReceipt({ receiptId: admitted }) {
      assert.equal(admitted, receiptId);
      return { raw, lineageInvalidationAvailable: true };
    },
    async commitOwnerDeferredReceipt(input) {
      const command = ownerDeferredReceiptCommitSchema.parse(input);
      assert.equal(command.expectedRaw, raw);
      timeline.push(command.kind);
      if (command.kind === 'prepare_forget') {
        const previous = JSON.parse(raw!);
        assert.equal(command.updatedReceipt.ownerForget?.requestId, requestId);
        raw = JSON.stringify(command.updatedReceipt);
        return (previous.ownerForget ? 'REPLAYED:' : 'PREPARED:') + raw;
      }
      assert.ok(command.kind === 'finish_forget' && invalidated);
      assert.equal(command.ownerForgetRequestId, requestId);
      // Emulate the fixed transaction receipt in memory. No backing store is mutated by this fixture.
      raw = null;
      return '1';
    },
    async invalidateOwnerDeferredReceipt(current) {
      assert.equal(current.expectedRaw, raw);
      assert.equal(current.reason, 'source_forgotten');
      timeline.push('invalidate');
      if (failInvalidation) throw new Error('invalidation unavailable');
      invalidated = true;
    },
  };
  const input = { action: 'forget', confirmed: true, receiptId, requestId, expectedRevision: deferredOwnerRevision(initial) };
  const run = (value = input) => dispatchPeopleOwnerDeferredAction(scope(), store, value, 100)
    .then(peopleDeferredActionResultSchema.parse);
  assert.deepEqual(await run(), { error: 'deferred_memory_unavailable' });
  assert.deepEqual(timeline, ['prepare_forget', 'invalidate']);
  assert.equal(JSON.parse(raw!).ownerForget.requestId, requestId);
  assert.deepEqual(await run({ ...input, expectedRevision: 'sha256:' + 'f'.repeat(64) }), { error: 'idempotency_conflict' });
  failInvalidation = false;
  timeline = [];
  assert.deepEqual(await run(), { action: 'forget', outcome: 'applied' });
  assert.deepEqual(timeline, ['prepare_forget', 'invalidate', 'finish_forget']);
  assert.deepEqual(await run(), { action: 'forget', outcome: 'replayed' });
  await assert.rejects(run({ ...input, confirmed: false }));
});

test('deferred callback delegates exact receipt authorization while browser access still needs Owner confirmation', async () => {
  const withdrawn = deferredPersonMemoryReceiptSchema.parse({ ...record, state: 'withdrawn' });
  const input = { action: 'withdraw', confirmed: true, receiptId, requestId, expectedRevision: deferredOwnerRevision(withdrawn) };
  const ownerScope = scope();
  let reads = 0;
  let authorized = true;
  const native: MemoryPeopleDeferredActionsPort = {
    async readOwnerDeferredReceipt({ receiptId: requested }) {
      reads++;
      if (!authorized || requested !== receiptId) throw new Error('native receipt authorization denied');
      return { raw: JSON.stringify(withdrawn), lineageInvalidationAvailable: true };
    },
    async commitOwnerDeferredReceipt() {
      assert.fail('A callback replay cannot write');
    },
    async invalidateOwnerDeferredReceipt() {
      assert.fail('A receipt without a write opportunity has no lineage to invalidate');
    },
  };
  const callbackScope = {
    ...ownerScope,
    async caller() {
      return {
        ...(await ownerScope.caller()),
        viewer: { type: 'cat' as const, catId: 'clerk' },
        privateOwnerAccess: false,
      };
    },
  };
  const unconfirmedBrowser = {
    ...ownerScope,
    async caller() {
      return { ...(await ownerScope.caller()), privateOwnerAccess: false };
    },
  };
  assert.deepEqual(await dispatchPeopleOwnerDeferredAction(unconfirmedBrowser, native, input), { error: 'invalid_action' });
  assert.equal(reads, 0);
  assert.deepEqual(await dispatchPeopleOwnerDeferredAction(callbackScope, native, input), { action: 'withdraw', outcome: 'replayed' });
  authorized = false;
  assert.deepEqual(await dispatchPeopleOwnerDeferredAction(callbackScope, native, input), { error: 'deferred_memory_unavailable' });
  assert.equal(reads, 2);
});
