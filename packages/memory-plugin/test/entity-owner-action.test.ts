import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { type EntityMemoryOwnerAction, entityOutputSchemas } from '@clowder-ai/plugin-memory-contract/entity';
import type { ModulePluginHostShape } from '@clowder-ai/plugin-sdk';
import Database from 'better-sqlite3';
import { EntityMemoryLifecycleStore } from '../src/entity/EntityMemoryLifecycleStore.js';
import { EntityHardForgottenError, EntityRegistryStore, entitySourceRevision } from '../src/entity/EntityRegistry.js';
import { importLegacyEntityOwnerReceipts } from '../src/entity/entity-owner-receipts.js';
import { createEntityDispatch } from '../src/operations/entity.js';

const owner = 'entity-owner';
const entityId = 'concept:owner-action';
const threadId = 'owner-thread';
const messageId = 'owner-message';
const requestId = (action: string) => 'entity-memory-owner-request-2026-' + action;

function setup(t: TestContext, visibilityScope = 'private:' + owner) {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  t.after(() => db.close());
  const registry = new EntityRegistryStore(db);
  const seed = {
    entityId,
    type: 'concept' as const,
    canonicalName: 'Original',
    aliases: ['Original alias'],
    visibilityScope,
    provenance: [{ source: 'proposal', threadId, messageId }],
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  registry.upsert([seed]);
  const expectedRevision = entitySourceRevision(registry.get(entityId)!);
  const state = {
    userId: owner, privateOwnerAccess: true, allowedThread: true, messageThread: threadId,
    active: true, revokeOnSourceRead: false,
  };
  const message = {
    id: messageId, threadId,
    userId: owner, catId: null, timestamp: 1, content: 'Original source', mentions: [], sourceRevision: 'fixture-revision',
  } satisfies NonNullable<Awaited<ReturnType<ModulePluginHostShape['messaging']['get']>>>;
  let writes = Promise.resolve();
  const storage = {
    db,
    runWrite<T>(work: () => T | Promise<T>) {
      const result = writes.then(work);
      writes = result.then(() => undefined, () => undefined);
      return result;
    },
  };
  const makeDispatch = (legacyActionExportRoot?: string) => createEntityDispatch(storage, {
    async caller() {
      const { userId, privateOwnerAccess } = state;
      return { userId, privateOwnerAccess, viewer: { type: 'user' }, threadId, invocationId: 'fixture' };
    },
    async canReadThread(id) {
      assert.equal(id, threadId);
      return state.allowedThread;
    },
    async assertCurrent() {
      if (!state.active) throw new Error('revoked');
    },
  }, {
    userId: owner,
    legacyActionExportRoot,
    messaging: { async get(id) {
      assert.equal(id, messageId);
      if (state.revokeOnSourceRead) state.active = false;
      return { ...message, threadId: state.messageThread };
    } },
  });
  const dispatch = makeDispatch();
  const apply = async (command: EntityMemoryOwnerAction, confirmed = true, handler = dispatch) =>
    entityOutputSchemas['entity.owner_action'].parse(await handler({
      operation: 'entity.owner_action', input: { entityId, command },
    }, confirmed));
  return { db, registry, state, apply, makeDispatch, expectedRevision, storage, seed };
}

test('entity owner actions enforce source and owner scope and preserve HTTP receipts', async (t) => {
  const { apply, makeDispatch, state, registry, expectedRevision } = setup(t);
  const correction = {
    action: 'correct' as const, requestId: requestId('correct'), expectedRevision,
    patch: { canonicalName: 'Corrected', aliases: ['Corrected alias'] },
  };
  assert.deepEqual(await apply(correction, false), { error: 'not_available' });
  state.privateOwnerAccess = false;
  assert.deepEqual(await apply(correction), { error: 'not_available' });
  state.privateOwnerAccess = true;
  state.userId = 'other-owner';
  assert.deepEqual(await apply(correction), { error: 'not_available' });
  state.userId = owner;
  state.allowedThread = false;
  assert.deepEqual(await apply(correction), { error: 'source_unavailable' });
  state.allowedThread = true;
  state.messageThread = 'different-thread';
  assert.deepEqual(await apply(correction), { error: 'source_unavailable' });
  state.messageThread = threadId;
  state.revokeOnSourceRead = true;
  await assert.rejects(apply(correction), /revoked/);
  assert.equal(registry.get(entityId)?.canonicalName, 'Original');
  state.revokeOnSourceRead = false;
  state.active = true;
  const corrected = await apply(correction);
  assert.ok('revision' in corrected);
  assert.equal(corrected.outcome, 'applied');
  assert.equal(registry.get(entityId)?.canonicalName, 'Corrected');
  assert.deepEqual(await apply({
    ...correction, patch: { aliases: ['Corrected alias'], canonicalName: 'Corrected' },
  }, true, makeDispatch()), { ...corrected, outcome: 'replayed' });
  assert.deepEqual(await apply({ ...correction, patch: { canonicalName: 'Different' } }), { error: 'idempotency_conflict' });
  assert.deepEqual(await apply({ ...correction, requestId: requestId('new') }), { error: 'stale_revision' });
  const retired = await apply({ action: 'retire', requestId: requestId('retire'), expectedRevision: corrected.revision });
  assert.ok('revision' in retired);
  assert.equal(retired.status, 'retired');
  assert.deepEqual(await apply({
    ...correction, requestId: requestId('retired-correction'), expectedRevision: retired.revision,
  }), { error: 'not_available' });
  const forget = {
    action: 'hard_forget' as const, requestId: requestId('forget'), confirmed: true as const, expectedRevision: retired.revision,
  };
  const forgotten = await apply(forget);
  assert.deepEqual(forgotten, {
    action: 'hard_forget', outcome: 'applied', memoryId: entityId,
    forgetScope: {
      canonicalMemory: 'deleted', derivedProjections: 'invalidated', originalSource: 'preserved', immutableAudit: 'retained',
    },
  });
  assert.equal(registry.get(entityId), null);
  assert.deepEqual(await apply(forget), { ...forgotten, outcome: 'replayed' });
});

test('entity mutation and receipt roll back together, and concurrent retries only apply once', async (t) => {
  const { db, registry, apply, expectedRevision } = setup(t);
  const correction = {
    action: 'correct' as const, requestId: requestId('atomic'), expectedRevision, patch: { canonicalName: 'Corrected' },
  };
  db.exec(`CREATE TRIGGER fail_entity_action_receipt BEFORE INSERT ON entity_memory_owner_action_evidence
    BEGIN SELECT RAISE(ABORT, 'fixture receipt failure'); END`);
  await assert.rejects(apply(correction), /fixture receipt failure/);
  assert.equal(registry.get(entityId)?.canonicalName, 'Original');
  db.exec('DROP TRIGGER fail_entity_action_receipt');
  const [first, second] = await Promise.all([apply(correction), apply(correction)]);
  assert.ok('outcome' in first);
  assert.equal(first.outcome, 'applied');
  assert.deepEqual(second, { ...first, outcome: 'replayed' });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM entity_memory_owner_action_evidence').pluck().get(), 1);
});

test('foreign browser contexts cannot mutate workspace entities, and imported receipts reserve their IDs', async (t) => {
  const { db, apply, state, expectedRevision, registry } = setup(t, 'workspace');
  const command = { action: 'retire' as const, requestId: requestId('imported'), expectedRevision };
  state.userId = 'other-owner';
  assert.deepEqual(await apply(command), { error: 'not_available' });
  state.userId = owner;
  db.prepare(`INSERT INTO entity_memory_owner_action_evidence
    (owner_user_id, entity_id, request_id, action, result_revision, result_status, applied_at)
    VALUES (?, ?, ?, 'correct', ?, 'active', '2026-01-01T00:00:00.000Z')`)
    .run(owner, entityId, command.requestId, expectedRevision);
  assert.deepEqual(await apply(command), { error: 'idempotency_conflict' });
  assert.equal(registry.get(entityId)?.status, 'active');
});

test('entity hard-forget removes private projections, retains evidence, and cannot recreate the Entity', async (t) => {
  const { registry, db, state, apply, expectedRevision, seed, makeDispatch } = setup(t);
  db.exec(`INSERT INTO evidence_docs(anchor, kind, status, title, updated_at)
      VALUES ('original-doc', 'decision', 'active', 'Original source', '2026-01-01T00:00:00.000Z');
    INSERT INTO entity_mention_entity_heads(entity_id, generation) VALUES ('concept:owner-action', 1);
    INSERT INTO entity_mentions(entity_id, doc_anchor, passage_id, surface, surface_norm, source, provenance_json, created_at)
      VALUES ('concept:owner-action', 'original-doc', '', 'Original', 'original', 'fixture', '[]', '2026-01-01T00:00:00.000Z');`);
  assert.equal(db.prepare('SELECT COUNT(*) FROM entity_mention_rows').pluck().get(), 1);
  const forget = { action: 'hard_forget' as const, requestId: requestId('closure'), confirmed: true as const, expectedRevision };
  assert.deepEqual(await apply(forget, false), { error: 'not_available' });
  assert.deepEqual(await apply({ ...forget, expectedRevision: 'sha256:' + 'f'.repeat(64) }), { error: 'stale_revision' });
  state.allowedThread = false;
  const result = await apply(forget);
  assert.ok('outcome' in result);
  assert.equal(result.outcome, 'applied');
  assert.equal(registry.get(entityId), null);
  assert.equal(db.prepare('SELECT COUNT(*) FROM entity_aliases').pluck().get(), 0);
  assert.equal(db.prepare('SELECT COUNT(*) FROM entity_mention_rows').pluck().get(), 0);
  assert.equal(db.prepare('SELECT title FROM evidence_docs WHERE anchor = ?').pluck().get('original-doc'), 'Original source');
  assert.equal(db.prepare('SELECT COUNT(*) FROM entity_revision_events').pluck().get(), 1);
  assert.equal(registry.upsert([seed], { source: 'seed-sync' }), false);
  assert.throws(() => registry.upsert([seed], { source: 'proposal-approval' }), EntityHardForgottenError);
  assert.deepEqual(await apply(forget, true, makeDispatch()), { ...result, outcome: 'replayed' });
  assert.deepEqual(await apply({ ...forget, requestId: requestId('absent') }), { error: 'not_available' });
});

for (const status of ['pending', 'applied'] as const) {
  test(`entity hard-forget replays a verified historical ${status} receipt only after exact private import`, async (t) => {
    const { db, apply, storage, expectedRevision, makeDispatch } = setup(t);
    const request = { action: 'hard_forget' as const, requestId: requestId(status), confirmed: true as const, expectedRevision };
    const { requestId: id } = request;
    const updatedAt = Date.parse('2026-01-02T00:00:00.000Z');
    assert.deepEqual(new EntityMemoryLifecycleStore(db).hardForget({
      ownerUserId: owner, entityId, expectedRevision, requestId: id, updatedAt,
    }), { outcome: 'forgotten' });
    const dir = mkdtempSync(join(tmpdir(), 'legacy-entity-owner-actions-'));
    const path = join(dir, 'legacy-entity-owner-actions.json');
    t.after(() => { unlinkSync(path); rmdirSync(dir); });
    const importReceipts = () => importLegacyEntityOwnerReceipts(storage, dir, owner, async () => {});
    assert.deepEqual(await importReceipts(), { imported: 0 });
    assert.deepEqual(await apply(request), { error: 'idempotency_conflict' });
    const redisKey = 'owner-memory-action:' + createHash('sha256').update([owner, 'entity', entityId, id].join('\0')).digest('hex');
    // Host hashes sorted legacy envelope keys, including the entire confirmed command.
    const requestDigest = 'sha256:' + createHash('sha256').update(JSON.stringify({
      command: { action: 'hard_forget', confirmed: true, expectedRevision, requestId: id },
      lane: 'entity', memoryId: entityId, ownerUserId: owner, requestId: id,
    })).digest('hex');
    const result = {
      action: 'hard_forget', outcome: 'applied', memoryId: entityId,
      forgetScope: {
        canonicalMemory: 'deleted', derivedProjections: 'invalidated', originalSource: 'preserved', immutableAudit: 'retained',
      },
    };
    const receipt = {
      version: 1, ownerUserId: owner, lane: 'entity', memoryId: entityId, requestId: id, requestDigest,
      startedAt: updatedAt, status, ...(status === 'applied' ? { completedAt: updatedAt, result } : {}),
    };
    const writeExport = (key: string, row: object) => writeFileSync(path, JSON.stringify({ v: 1, records: { [key]: row } }));
    writeExport(redisKey + 'wrong', receipt);
    await assert.rejects(importReceipts(), /key_or_scope_mismatch/);
    assert.deepEqual(await apply(request), { error: 'idempotency_conflict' });
    writeExport(redisKey, receipt);
    if (status === 'pending') {
      assert.deepEqual(await importReceipts(), { imported: 1 });
    } else {
      assert.deepEqual(await apply(request, true, makeDispatch(dir)), { ...result, outcome: 'replayed' });
    }
    assert.deepEqual(await importReceipts(), { imported: 0 });
    assert.deepEqual(await apply(request, true, makeDispatch()), { ...result, outcome: 'replayed' });
    assert.deepEqual(await apply({ ...request, expectedRevision: 'sha256:' + 'f'.repeat(64) }), { error: 'idempotency_conflict' });
  });
}
