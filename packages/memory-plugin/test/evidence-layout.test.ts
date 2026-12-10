import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { matterOutputSchemas } from '@clowder-ai/plugin-memory-contract/matter';
import { writeSearchAnswer } from '@clowder-ai/plugin-memory-contract/search-answer';
import { maintainSummaryProjection } from '@clowder-ai/plugin-memory-contract/summary-writes';
import Database from 'better-sqlite3';
import { EntityRegistryStore } from '../src/entity/EntityRegistry.js';
import type { MemoryHostPorts } from '../src/host-port.js';
import { MatterMemoryStore } from '../src/matters/MatterMemoryStore.js';
import { openMemoryStorage } from '../dist/open-memory-storage.js';
import { createMatterService, dispatchMatter, prepareMatterOpening } from '../dist/operations/matter.js';

const nativeBinding = fileURLToPath(new URL(
  `../dist/native/${process.platform}-${process.arch}-abi${process.versions.modules}.node`, import.meta.url,
));

test('later Matter pages and directories tell cats the author role without disclosing the watcher', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'memory-watcher-layout-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'evidence.sqlite');
  const original = new Database(path, { nativeBinding });
  original.exec(await readFile(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  original.exec(`INSERT INTO schema_version VALUES (84, '2026-11-30'), (89, '2026-12-01');
    ALTER TABLE memory_matters ADD COLUMN description_author_role TEXT;
    INSERT INTO memory_matters(matter_id, owner_user_id, title, description, revision, status, created_at, updated_at,
      description_author_json, description_author_role) VALUES
      ('watcher-page', 'owner', 'Earlier notes', 'Watcher summary', 1, 'active', 1, 1,
       '{"kind":"agent","catId":"watcher-private-id"}', 'watcher'),
      ('ordinary-page', 'owner', 'Newer notes', 'Ordinary summary', 1, 'active', 2, 2,
       '{"kind":"agent","catId":"ordinary-cat"}', NULL);
    INSERT INTO memory_matter_entries(entry_id, matter_id, source_key, source_json, status, created_at) VALUES
      ('a', 'watcher-page', 'first', '{"kind":"thread","threadId":"thread-1","origin":"explicit"}', 'active', 1),
      ('b', 'watcher-page', 'second', '{"kind":"thread","threadId":"thread-2","origin":"explicit"}', 'active', 1);`);
  original.close();

  const storage = await openMemoryStorage({ memoryDatabase: { canonicalPath: path, storageFormat: 1 },
    memoryData: { dataDir: root, eventDbPath: ':memory:' } } as MemoryHostPorts);
  try {
    const source = {
      caller: async () => ({ userId: 'owner', viewer: { type: 'cat' as const, catId: 'reader' }, invocationId: 'turn', threadId: 'thread-1' }),
      assertCurrent: async () => {},
      canReadThread: async () => true, readMessage: async () => null,
      currentTrigger: async () => ({ status: 'ordinary' as const }),
    };
    const service = createMatterService(storage, source);
    const dispatch = (request: unknown) => dispatchMatter(service, source.caller, request);
    const read = async (cursor?: string) => matterOutputSchemas['matter.read'].parse(await dispatch({
      operation: 'matter.read', input: { matterId: 'watcher-page', options: { limit: 1, cursor } },
    }));
    const first = await read();
    assert.ok(first.nextCursor);
    assert.equal(first.matter.descriptionAuthorRole, 'watcher');
    assert.equal(first.matter.descriptionAuthor, undefined);
    const next = await read(first.nextCursor);
    assert.deepEqual(next.matter, first.matter);
    assert.equal(next.entries[0]?.entryId, 'b');

    for (const operation of ['matter.project', 'matter.read_for_invocation'] as const) {
      const result = matterOutputSchemas[operation].parse(await dispatch({
        operation, input: { matterId: 'watcher-page', ...(operation === 'matter.read_for_invocation' ? { options: {} } : {}) },
      }));
      assert.deepEqual(result?.matter, first.matter);
    }
    const catalog = async (cursor?: string) => matterOutputSchemas['matter.catalog'].parse(await dispatch({
      operation: 'matter.catalog', input: { limit: 1, cursor },
    }));
    const directoryPage = await catalog();
    assert.ok(directoryPage.nextCursor);
    assert.deepEqual(directoryPage.items.map((item) => item.matterId), ['watcher-page']);
    const related = directoryPage.items[0]!;
    assert.ok(!('unavailable' in related));
    assert.equal(related.descriptionAuthorRole, 'watcher');
    assert.equal(related.descriptionAuthor, undefined);
    const ordinary = (await catalog(directoryPage.nextCursor)).items[0]!;
    assert.ok(!('unavailable' in ordinary));
    assert.deepEqual(ordinary.descriptionAuthor, { kind: 'agent', catId: 'ordinary-cat' });
    assert.equal(ordinary.descriptionAuthorRole, undefined);

    const opening = matterOutputSchemas['matter.opening'].parse(await dispatch({ operation: 'matter.opening', input: {} }));
    assert.match(opening, /"descriptionAuthorRole":"watcher"/);
    assert.match(opening, /作者：守望猫/);
    assert.doesNotMatch(opening, /watcher-private-id/);
    const scope = { ownerUserId: 'owner', catId: 'reader', threadId: 'thread-1', invocationId: 'turn' };
    const turn = {
      ...scope, sessionEpoch: 1, recentMessageRefs: [],
      triggerMessage: { id: 'message', text: 'continue', origin: 'human' as const },
      presentationBudget: { maxChars: 12_000, maxFragments: 6 },
    };
    const caller = { ...scope, userId: 'owner', ownerAuthProvenance: 'strict' as const, assertCurrent: source.assertCurrent };
    assert.deepEqual(await prepareMatterOpening(service, turn, caller), [
      { id: 'matter-directory', tier: 'context', text: opening },
    ]);
    assert.deepEqual(await prepareMatterOpening(service, turn, { ...caller, userId: 'neighbor' }), []);
    const epochAfterCorrection = { ...turn, sessionEpoch: 2 };
    storage.db.prepare("UPDATE memory_matters SET title='Corrected notes', revision=2 WHERE matter_id='watcher-page'").run();
    const [updated] = await prepareMatterOpening(service, epochAfterCorrection, caller);
    assert.match(updated?.text ?? '', /Corrected notes/);
    assert.doesNotMatch(updated?.text ?? '', /Earlier notes/);
    const revoked = AbortSignal.abort(new Error('activation revoked'));
    await assert.rejects(() => prepareMatterOpening(service, turn, { ...caller, signal: revoked }), /activation revoked/);
  } finally {
    await storage.close();
  }
});

test('opens additive later evidence and preserves authored Matter history during new writes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'memory-evidence-layout-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'evidence.sqlite');
  const options = { memoryDatabase: { canonicalPath: path, storageFormat: 1 },
    memoryData: { dataDir: root, eventDbPath: ':memory:' } } as MemoryHostPorts;
  const original = new Database(path, { nativeBinding });
  original.exec(await readFile(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  original.exec(`INSERT INTO schema_version VALUES (84, '2026-11-30'), (88, '2026-12-01');
    ALTER TABLE memory_matter_requests ADD COLUMN later_metadata TEXT;
    ALTER TABLE memory_matters ADD COLUMN description_author_role TEXT;
    INSERT INTO memory_matters(matter_id, owner_user_id, title, description, revision, status, created_at, updated_at,
      description_author_json) VALUES('old', 'owner', 'Title', 'Earlier copy', 1, 'active', 1, 1,
      '{"kind":"agent","catId":"original-cat"}');
    UPDATE memory_matters SET description_author_role='watcher' WHERE matter_id='old';`);
  original.close();

  const storage = await openMemoryStorage(options);
  try {
    const store = new MatterMemoryStore(storage.db);
    assert.deepEqual(store.get('owner', 'old')?.descriptionAuthor, { kind: 'agent', catId: 'original-cat' });
    assert.equal(store.get('neighbor', 'old'), null);
    const role = storage.db.prepare("SELECT description_author_role FROM memory_matters WHERE matter_id='old'").pluck();
    await storage.runWrite(() => store.write('owner', 'owner', {
      operation: 'edit', matterId: 'old', expectedRevision: 1, title: 'Updated title', description: 'Earlier copy',
      requestId: 'rename-test',
    }, [], undefined, { kind: 'user', userId: 'owner' }));
    assert.equal(role.get(), 'watcher');
    const receipt = await storage.runWrite(() => store.write('owner', 'owner', {
      operation: 'edit', matterId: 'old', expectedRevision: 2, title: 'Title', description: 'New author',
      requestId: 'edit-test',
    }, [], undefined, { kind: 'user', userId: 'owner' }));
    assert.equal(receipt.matter.revision, 3);
    assert.equal(role.get(), null);
    assert.deepEqual(store.get('owner', 'old')?.descriptionAuthor, { kind: 'user', userId: 'owner' });
    const claim = await storage.runWrite(() => storage.db.transaction(() => writeSearchAnswer(storage.db, 'owner', {
      kind: 'claim', producer: { kind: 'invocation', id: 'invocation', catId: 'cat' }, operationId: 'prepare',
      targetThreadId: 'thread', requestDigest: 'a'.repeat(64), initial: { state: 'prepared', responseJson: '{}' },
    })).immediate());
    assert.equal(claim.status, 'claimed');
    storage.db.prepare('INSERT INTO summary_state(thread_id) VALUES (?)').run('thread');
    assert.equal(await storage.runWrite(() => maintainSummaryProjection(storage.db, 'owner', { kind: 'mark-dirty' })), true);
    assert.equal(storage.db.prepare('SELECT pending_message_count FROM summary_state').pluck().get(), 1);
    await storage.runWrite(() => new EntityRegistryStore(storage.db).refreshMentions(['fixture-doc']));
    assert.equal(storage.db.prepare('SELECT MAX(version) FROM schema_version').pluck().get(), 88);
  } finally {
    await storage.close();
  }

  const legacyReader = new Database(path, { nativeBinding, readonly: true });
  try {
    assert.deepEqual(legacyReader.prepare("SELECT description_author_json, description_author_role FROM memory_matters WHERE matter_id='old'").get(), {
      description_author_json: '{"kind":"user","userId":"owner"}',
      description_author_role: null,
    });
  } finally {
    legacyReader.close();
  }

  const missingTrigger = new Database(path, { nativeBinding });
  missingTrigger.exec('DROP TRIGGER entity_mentions_insert');
  missingTrigger.close();
  const beforeTriggerProbe = await readFile(path);
  await assert.rejects(openMemoryStorage(options), /cannot modify entity_mentions because it is a view/);
  assert.deepEqual(await readFile(path), beforeTriggerProbe);

  const incompatible = new Database(path, { nativeBinding });
  incompatible.exec(`DROP TABLE summary_state;
    CREATE TABLE summary_state(thread_id TEXT, last_summarized_message_id TEXT);`);
  incompatible.close();
  const beforeProbe = await readFile(path);
  await assert.rejects(openMemoryStorage(options), /cannot write summary_state.*incompatible evidence layout/);
  assert.deepEqual(await readFile(path), beforeProbe);
});
