import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { peopleOutputSchemas, type PeopleCallbackAuthority } from '@clowder-ai/plugin-memory-contract/people';
import Database from 'better-sqlite3';
import type { MemoryHostPorts } from '../src/host-port.js';
import { createPeopleCallbackReads } from '../src/operations/people-read.js';
import { createPrivatePeopleStore } from '../src/people/people-private-store.js';
import { personMemoryCardRevision } from '../src/people/person-memory-card-revision.js';

const owner = 'owner-1';
const otherOwner = 'owner-2';
const personId = 'person_fixture';
const claimId = 'person_claim_fixture';
const relationshipId = 'relationship_fixture';
const original = { kind: 'message', threadId: 'source-thread', messageId: 'original' };
const principal = {
  kind: 'invocation', userId: owner, catId: 'reviewer', invocationId: 'child-one',
  parentInvocationId: 'parent', threadId: 'thread',
} as const;
const invocation = { producerKind: 'invocation' } as const;
const agentKey = { producerKind: 'agent-key' } as const;
const url = (operation: 'people.recall' | 'people.drill') => '/api/callbacks/person-memory/' + operation.slice(7);
const httpSemantics = (operation: 'people.recall' | 'people.drill', body: object) =>
  ({ method: 'POST', route: url(operation), params: {}, query: {}, body });

// Match the persisted Host receipt format so the same pre-cutover request can be replayed.
const legacyHash = (value: unknown) => createHash('sha256').update(JSON.stringify(value, (_key, part) =>
  part && typeof part === 'object' && !Array.isArray(part)
    ? Object.fromEntries(Object.entries(part).sort(([a], [b]) => a.localeCompare(b)))
    : part,
)).digest('hex');

async function fixture(t: TestContext) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  const runWrite = async <T>(work: () => T | Promise<T>) => work();
  const store = createPrivatePeopleStore(db, runWrite);
  let caller: Awaited<ReturnType<MemoryHostPorts['memorySource']['caller']>> = {
    userId: owner, viewer: { type: 'cat', catId: 'reviewer' }, threadId: 'thread', invocationId: principal.invocationId,
  };
  let active = true;
  const assertCurrent = async () => { if (!active) throw new Error('disabled'); };
  function seed(userId: string, value: string) {
    const access = store.forOwner(userId, assertCurrent);
    const approved = { kind: 'card_approval', authorizedAt: 100, candidateId: 'person_candidate_fixture', draftId: 'person_draft_fixture' };
    const base = { ownerUserId: userId, personId, materializedBy: approved, sourceRefs: [original] };
    access.writeValue({ family: 'person', id: personId }, JSON.stringify({
      ...base, displayName: 'Atlas', privateAliases: ['Atlas'], status: 'active', createdAt: 100,
    }));
    access.writeValue({ family: 'claim', id: claimId }, JSON.stringify({
      ...base, claimId, status: 'current', recordedAt: 150, payload: {
        kind: 'reported_fact', predicate: 'team', value, assertedBy: 'owner',
      },
    }));
    access.writeValue({ family: 'relationship', id: relationshipId }, JSON.stringify({
      ...base, relationshipId, status: 'current', createdAt: 100,
      transitions: [{ status: 'current', recordedAt: 100, materializedBy: approved, sourceRefs: [original] }],
    }));
    access.addMember({ family: 'alias', id: 'atlas' }, personId, null);
    access.addMember({ family: 'personClaims', id: personId }, claimId, 150);
    access.addMember({ family: 'personRelationships', id: personId }, relationshipId, 100);
  }
  seed(owner, 'Reliability');
  seed(otherOwner, 'Research');
  const dispatch = await createPeopleCallbackReads({ db, runWrite }, { async caller() { return caller; }, assertCurrent }, store);
  const request = (operation: 'people.recall' | 'people.drill', input: object, requestSemantics: unknown,
    authority: PeopleCallbackAuthority = principal) => ({
      operation, input, acknowledgement: { principal: authority, requestSemantics },
    });
  return { db, request, dispatch, setCaller(next: typeof caller) { caller = next; }, disable() { active = false; } };
}

test('private recall normalizes aliases and replays the exact legacy Host digest without a duplicate usage read', async (t) => {
  const f = await fixture(t);
  const body = { alias: '  Ａｔｌａｓ  ' };
  const semantics = httpSemantics('people.recall', body);
  const recall = (readRequestId?: string) => f.request('people.recall', { ...body, readRequestId }, semantics);
  const preview = peopleOutputSchemas['people.recall'].parse(await f.dispatch(recall(), invocation));
  assert.equal(preview.status, 'resolved');
  assert.equal(preview.card.facts[0]?.text, 'team: Reliability');
  assert.equal(preview.usageRecorded, false);
  const requestId = 'old-recall';
  const key = legacyHash([owner, principal.catId, requestId]);
  const oldDigest = legacyHash([
    JSON.stringify([owner, principal.catId, principal.kind, principal.threadId, principal.parentInvocationId]),
    semantics,
    [{ family: 'person_entity', anchor: `person-memory:${personId}`,
      sourceRevision: personMemoryCardRevision(preview.card), memoryRevision: preview.personRevision }],
  ]);
  f.db.prepare(`INSERT INTO memory_direct_read_requests
    (request_key, owner_user_id, consumer_cat_id, principal_kind, thread_id, invocation_id, request_digest, occurred_at)
    VALUES (?, ?, ?, 'invocation', ?, ?, ?, 10)`).run(key, owner, principal.catId, principal.threadId, 'parent', oldDigest);
  f.db.prepare(`INSERT INTO memory_direct_read_events
    (event_id, request_key, resolver_family, source_anchor, source_revision, memory_revision)
    VALUES ('legacy-read', ?, 'person_entity', ?, ?, ?)`).run(
    key, `person-memory:${personId}`, personMemoryCardRevision(preview.card), preview.personRevision,
  );
  assert.deepEqual(await f.dispatch(recall(requestId), invocation), { ...preview, readRequestId: requestId, usageRecorded: true });
  const changed = { alias: 'Atlas' };
  assert.deepEqual(await f.dispatch(f.request('people.recall', { ...changed, readRequestId: requestId },
    httpSemantics('people.recall', changed)), invocation), { status: 409, error: 'memory_read_request_changed', readRequestId: requestId });
  assert.deepEqual(f.db.prepare('SELECT event_id FROM memory_direct_read_events').pluck().all(), ['legacy-read']);
});

test('drill shares one authenticated parent budget across children and rejects changed bodies before charging', async (t) => {
  const f = await fixture(t);
  const body = { personId, item: { kind: 'claim', id: claimId }, timeWindow: { from: 0, to: 200 } };
  const drill = (id: string, actor: PeopleCallbackAuthority = principal, input = body) => f.dispatch(
    f.request('people.drill', { ...input, readRequestId: id }, httpSemantics('people.drill', input), actor), invocation,
  ).then(peopleOutputSchemas['people.drill'].parse);
  const first = await drill('first');
  assert.equal(first.status, 'ok');
  const child = { ...principal, invocationId: 'child-two' };
  f.setCaller({ userId: owner, viewer: { type: 'cat', catId: child.catId }, threadId: child.threadId, invocationId: child.invocationId });
  await assert.rejects(drill('first'), /access denied/);
  assert.deepEqual(await drill('first', child), first);
  assert.deepEqual(await drill('first', child, { ...body, timeWindow: { from: 0, to: 300 } }),
    { status: 409, error: 'memory_read_request_changed', readRequestId: 'first' });
  assert.equal((await drill('second', child)).status, 'ok');
  assert.equal((await drill('third', child)).status, 'ok');
  assert.deepEqual(await drill('fourth', child), { status: 'budget_exceeded', readRequestId: 'fourth', usageRecorded: true });
  assert.equal(f.db.prepare('SELECT COUNT(*) FROM memory_direct_read_events').pluck().get(), 3);
  assert.deepEqual(f.db.prepare('SELECT DISTINCT invocation_id FROM memory_direct_read_requests').pluck().all(), ['parent']);
});

test('agent-key callbacks read their own private namespace and require the exact signed carrier', async (t) => {
  const f = await fixture(t);
  const authority = { kind: 'agent_key', userId: otherOwner, catId: 'reviewer', agentKeyId: 'registered-key' } as const;
  const body = { alias: 'Atlas' };
  const recall = f.request('people.recall', { ...body, readRequestId: 'key-read' }, httpSemantics('people.recall', body), authority);
  f.setCaller({ userId: otherOwner, viewer: { type: 'cat', catId: 'reviewer' }, threadId: 'default', invocationId: authority.agentKeyId });
  await assert.rejects(f.dispatch(recall, invocation), /access denied/);
  await assert.rejects(f.dispatch(f.request('people.recall', recall.input, recall.acknowledgement.requestSemantics,
    { ...authority, agentKeyId: 'forged' }), agentKey), /access denied/);
  await assert.rejects(f.dispatch(f.request('people.recall', recall.input, recall.acknowledgement.requestSemantics,
    { ...authority, userId: owner }), agentKey), /access denied/);
  const result = peopleOutputSchemas['people.recall'].parse(await f.dispatch(recall, agentKey));
  assert.equal(result.status, 'resolved');
  assert.equal(result.card.facts[0]?.text, 'team: Research');
  assert.deepEqual(f.db.prepare('SELECT owner_user_id, principal_kind, thread_id, invocation_id FROM memory_direct_read_requests').get(),
    { owner_user_id: otherOwner, principal_kind: 'agent_key', thread_id: null, invocation_id: null });
  f.disable();
  await assert.rejects(f.dispatch(recall, agentKey), /disabled/);
});
