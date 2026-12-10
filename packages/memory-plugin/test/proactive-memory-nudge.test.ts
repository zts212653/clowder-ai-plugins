import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { TurnInitPayload, TurnProviderSettlePayload } from '@clowder-ai/plugin-contract';
import type { PluginActionContext } from '@clowder-ai/plugin-sdk';
import Database from 'better-sqlite3';
import { EntityRegistryStore } from '../src/entity/EntityRegistry.js';
import { openWorkerEntityProposals } from '../src/operations/entity-owned-proposals.js';
import { createPrivatePeopleStore } from '../src/people/people-private-store.js';
import { candidatePolicy, detectProactiveCandidates, type OwnerWindow } from '../src/proactive-memory/candidate.js';
import { createProactiveNudgeReceipts } from '../src/proactive-memory/nudge-receipts.js';
import { createProactiveRegistry } from '../src/proactive-memory/registry.js';
import { createProactiveMemoryNudges } from '../src/proactive-memory/turn-nudges.js';

const at = Date.now();
const complete = {
  kind: 'complete', untilInclusive: at,
  rows: [
    { id: 'first', threadId: 'prior', occurredAt: at - 2_000, text: 'Alden' },
    { id: 'second', threadId: 'prior', occurredAt: at - 1_000, text: 'Alden Alden' },
    { id: 'trigger', threadId: 'current', occurredAt: at, text: 'Alden' },
  ],
} satisfies OwnerWindow;

test('F282 uses distinct cross-thread messages, complete lexical candidates and the old burst threshold', () => {
  const results = detectProactiveCandidates(complete);
  assert.equal(results.length, 1);
  assert.equal(results[0].phrase, 'Alden');
  assert.equal(results[0].distinctThreadCount, 2);
  assert.equal(results[0].distinctMessageCount, 3);
  assert.equal(results[0].frequency.recentBurst.eligibleMessageCount, 3);
  assert.deepEqual(results[0].sourceCoordinates.map(({ threadId, messageIds }) => [threadId, messageIds]), [
    ['current', ['trigger']], ['prior', ['first', 'second']],
  ]);
  assert.deepEqual(detectProactiveCandidates({ ...complete, rows: complete.rows.slice(0, 2) }), []);
  const old = [1, 2, 3, 4].map((i) => ({
    id: 'old-' + i, threadId: 'other', occurredAt: at - candidatePolicy.recentWindowMs - i, text: 'Alden',
  }));
  assert.deepEqual(detectProactiveCandidates({ ...complete, rows: [...old, ...complete.rows] }), []);
  let checks = 0;
  const oversized = { ...complete.rows[0], id: 'oversized', text: '会议'.repeat(30_000) };
  assert.deepEqual(detectProactiveCandidates({ ...complete, rows: [...complete.rows, oversized] }, () => ++checks < 50), []);
  assert.ok(checks >= 50);
});

test('F282 carries the same route facts across cats and finalizes its private claim only after actual presentation', async (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const storage = { db, runWrite: async <T>(run: () => T | Promise<T>) => run() };
  const caller = (catId: string, invocationId: string): PluginActionContext => ({
    catId, invocationId, threadId: 'current', userId: 'runner', ownerAuthProvenance: 'strict',
    originTriggerMessageId: 'trigger', async assertCurrent() {},
  });
  const turn = (scope: PluginActionContext, group = 'route-real'): TurnInitPayload => ({
    ownerUserId: scope.userId, catId: scope.catId, threadId: scope.threadId, invocationId: scope.invocationId,
    sessionEpoch: 1, triggerMessage: { id: 'trigger', text: 'Alden', origin: 'human' },
    recentMessageRefs: [], turnSignals: { routeGroupId: group },
    presentationBudget: { maxChars: 12_000, maxFragments: 6 },
    presentation: { phase: 'prepare_presentation', attemptRef: 'prepare-' + scope.invocationId },
  });
  let scans = 0;
  let source: OwnerWindow = complete;
  const nudges = await createProactiveMemoryNudges(storage, async () => {
    scans++;
    return source;
  }, () => () => 'unregistered');
  t.after(() => nudges.close());
  const owner = caller('codex', 'child-one');
  const sibling = caller('opus', 'child-two');
  const [first, second] = await Promise.all([nudges.init(turn(owner), owner), nudges.init(turn(sibling), sibling)]);
  const firstOffer = first.presentationPlan?.offers[0];
  const secondOffer = second.presentationPlan?.offers[0];
  assert.ok(firstOffer && secondOffer);
  assert.equal(scans, 1);
  assert.match(firstOffer.envelope.segments.state ?? '', /「Alden」: 2 threads \/ 3 messages/);
  assert.equal(firstOffer.envelope.segments.state, secondOffer.envelope.segments.state);
  assert.deepEqual(firstOffer.envelope.admission.invalidators, [{ owner: 'owner_message_window', ref: 'trigger@' + at }]);
  assert.notEqual(firstOffer.opaqueRef, secondOffer.opaqueRef);
  const rows = db.prepare<[], { state: string; claim_id: string; delivered_at: number | null }>(
    'SELECT state,claim_id,delivered_at FROM proactive_memory_nudge_receipts',
  );
  const claimed = rows.all();
  assert.equal(claimed.length, 1);
  assert.equal(claimed[0].state, 'claimed');

  const validation = { ...turn(owner), presentation: undefined,
    turnSignals: { ...turn(owner).turnSignals, lifecycleValidation: { fragments: [{
      id: firstOffer.opaqueRef, presentationKey: firstOffer.opaqueRef, opaqueRefs: [firstOffer.opaqueRef],
    }] } } };
  assert.equal((await nudges.init(validation, owner)).fragments.length, 1);
  source = { ...complete, rows: complete.rows.slice(1) };
  assert.deepEqual(await nudges.init(validation, owner), { fragments: [] });
  source = complete;
  assert.equal((await nudges.init(validation, owner)).fragments.length, 1);
  const settlement = (scope: PluginActionContext, ref: string): TurnProviderSettlePayload => ({
    ownerUserId: scope.userId, catId: scope.catId, threadId: scope.threadId, invocationId: scope.invocationId,
    sessionEpoch: 1, phase: 'settle_presentation', attemptRef: 'prepare-' + scope.invocationId,
    deliveredRefs: [ref], delivery: { generationId: 'accepted-' + scope.invocationId, occurredAt: Date.now() },
  });
  assert.deepEqual(await nudges.settle(settlement(owner, secondOffer.opaqueRef), owner), { settledRefs: [] });
  assert.deepEqual(await nudges.settle(settlement(owner, firstOffer.opaqueRef), { ...owner, userId: 'outside' }), { settledRefs: [] });
  assert.deepEqual(rows.all(), claimed);
  assert.deepEqual(await nudges.settle(settlement(owner, firstOffer.opaqueRef), owner), { settledRefs: [firstOffer.opaqueRef] });
  const delivered = rows.all();
  assert.equal(delivered[0].state, 'delivered');
  assert.deepEqual(await nudges.settle(settlement(sibling, secondOffer.opaqueRef), sibling), { settledRefs: [secondOffer.opaqueRef] });
  assert.deepEqual(rows.all(), delivered);
  assert.deepEqual(await nudges.init(turn(owner, 'unrelated-route'), owner), { fragments: [] });
});

test('F282 honors an imported content-free delivered window and does not claim oversized or duplicate batches', (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const initial = createProactiveNudgeReceipts(db);
  const candidate = { ...detectProactiveCandidates(complete)[0], registryKind: 'unregistered' as const };
  const claim = initial.claim('another-owner', [candidate], at, 12_000);
  assert.equal(claim.length, 1);
  assert.equal(initial.finalize([claim[0].claimId], at), 1);
  const before = db.prepare('SELECT * FROM proactive_memory_nudge_receipts').all();
  const restored = createProactiveNudgeReceipts(db);
  assert.deepEqual(restored.claim('another-owner', [candidate], at + 1, 12_000), []);
  assert.deepEqual(restored.claim('runner', [candidate], at + 1, 1), []);
  const ownerHash = createHash('sha256').update('F282:owner\0another-owner').digest('hex');
  const subjectHash = createHash('sha256').update(['F282:subject', ownerHash, 'alden'].join('\0')).digest('hex');
  const stored = db.prepare('SELECT owner_scope_hash,subject_hash FROM proactive_memory_nudge_receipts').get();
  assert.deepEqual(stored, { owner_scope_hash: ownerHash, subject_hash: subjectHash });
  assert.deepEqual(db.prepare('SELECT * FROM proactive_memory_nudge_receipts').all(), before);
});

test('F282 exact registry excludes private foreign proposals and preserves owner pending and dormant suppression', (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  const runWrite = async <T>(run: () => T | Promise<T>) => run();
  const store = createPrivatePeopleStore(db, runWrite);
  openWorkerEntityProposals({ db, runWrite }, { async get() { return null; }, async send() {
    throw new Error('fixture does not publish');
  } });
  const registry = createProactiveRegistry(db, store, new EntityRegistryStore(db));
  const put = db.prepare('INSERT INTO memory_entity_proposals(id,owner_user_id,created_at,proposal_json) VALUES (?,?,?,?)');
  const insert = (id: string, ownerUserId: string, canonicalName: string, status: 'pending' | 'rejected') =>
    put.run(id, ownerUserId, at, JSON.stringify({
      proposalId: id, ownerUserId, canonicalName, status, entityId: 'entity:' + id,
      entityType: 'person', aliases: [], stance: 'unknown', visibilityScope: 'private:' + ownerUserId,
      provenance: [], rationale: 'fixture', sourceThreadId: 'current',
    }));
  insert('pending', 'runner', 'Alden', 'pending');
  insert('dormant', 'runner', 'Lara', 'rejected');
  insert('other', 'outside', 'Kai', 'pending');
  const resolve = registry('runner', async () => {});
  assert.equal(resolve('ＡＬＤＥＮ'), null);
  assert.equal(resolve('Lara'), null);
  assert.equal(resolve('Kai'), 'unregistered');
});
