import assert from 'node:assert/strict';
import test from 'node:test';
import { captureCandidateIdSchema, deferredPersonMemoryReceiptSchema } from '@clowder-ai/plugin-memory-contract/people';
import Database from 'better-sqlite3';
import { encodePeopleStorageCoordinate } from '../src/people/people-private-coordinate.js';
import { createPrivateDeferredReceipts } from '../src/people/people-private-deferred-store.js';

test('F276 private deferred queue shares the delta key and consumes only the exact active claim transactionally', async t => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const queue = createPrivateDeferredReceipts(db, async work => work());
  const receipt = deferredPersonMemoryReceiptSchema.parse({
    receiptId: 'deferred_person_' + 'f'.repeat(32), ownerUserId: 'fixture-owner', requesterCatId: 'codex',
    invocationId: 'origin-invocation', originMessageRef: { kind: 'message', threadId: 'origin', messageId: 'origin-msg' },
    subject: 'Synthetic Person', normalizedSubject: 'synthetic person',
    registryBinding: { kind: 'registered_person', ref: 'fixture-person' },
    sourceCoordinates: [{
      kind: 'message', sourceRef: { kind: 'message', threadId: 'origin', messageId: 'origin-msg' },
      resolvedDigest: '1'.repeat(64),
    }],
    sourceBundleDigest: '2'.repeat(64), dedupeHash: '3'.repeat(64),
    state: 'deferred', retention: 'owner_controlled_no_ttl', createdAt: 100, updatedAt: 100,
  });
  const ref = { ownerUserId: receipt.ownerUserId, receiptId: receipt.receiptId };
  const proposalId = captureCandidateIdSchema.parse('person_candidate_' + '8'.repeat(32));
  const key = encodePeopleStorageCoordinate({ family: 'deferredDedupe', id: receipt.dedupeHash });
  db.prepare('INSERT INTO people_private_value VALUES (?,?,?)').run(receipt.ownerUserId, key, 'proposal:' + proposalId);
  assert.deepEqual(await queue.stage(receipt), { outcome: 'already_proposed', proposalId });
  db.prepare('DELETE FROM people_private_value WHERE owner=? AND coordinate=?').run(receipt.ownerUserId, key);
  const staged = await queue.stage(receipt);
  assert.ok('outcome' in staged && staged.outcome === 'created');
  const claim = { ...ref, processorCatId: 'codex', processingThreadId: 'clerk', claimId: 'claim', leaseMs: 30, now: 110 };
  assert.equal((await queue.claim(claim)).outcome, 'claimed');
  assert.equal((await queue.claim({ ...claim, claimId: 'rival' })).outcome, 'claimed_elsewhere');
  const processing = { ...claim, processingMessageId: 'processing-msg', now: 111 };
  assert.equal((await queue.bindProcessingMessage(processing)).outcome, 'bound');
  const invocation = { ...processing, processorInvocationId: 'clerk-invocation', now: 112 };
  assert.equal((await queue.bindProcessorInvocation({ ...invocation, processingMessageId: 'foreign' })).outcome, 'conflict');
  assert.equal((await queue.bindProcessorInvocation(invocation)).outcome, 'bound');
  const link = { ...invocation, now: 113, dedupeHash: receipt.dedupeHash, registryBinding: receipt.registryBinding!, proposalId };
  assert.throws(() => db.transaction(() => {
    assert.equal(queue.linkProposal(link), true);
    throw new Error('proposal write failed');
  }).immediate(), /proposal write failed/);
  assert.equal(queue.get(ref.ownerUserId, ref.receiptId)?.state, 'claimed');
  assert.equal(db.transaction(() => queue.linkProposal(link)).immediate(), true);
  const terminal = queue.get(ref.ownerUserId, ref.receiptId);
  assert.equal(terminal?.state, 'proposed');
  assert.equal(terminal?.sourceCoordinates, undefined);
  assert.equal(terminal?.processingMessageId, undefined);
  assert.deepEqual(await queue.hardForget(ref), { outcome: 'proposal_bound', proposalId });
  assert.deepEqual(queue.scan('other-owner', '0').records, []);
});