import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import test from 'node:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openMemoryStorage } from '../dist/open-memory-storage.js';
import { createOwnedThreadArchiveBackfill } from '../dist/operations/owned-thread-archive-backfill.js';
import {
  createOwnedThreadIndexRefresh,
  type OwnerThreadIndexMessage,
} from '../dist/operations/owned-thread-index-refresh.js';
import { createOwnedThreadIndexSource } from '../dist/operations/owned-thread-index-source.js';
import { createThreadIndexQueue } from '../dist/operations/thread-index-queue.js';
import type { MemoryHostPorts } from '../src/host-port.js';

test('bulk private refresh suppresses derived titles and passages and retires only missing old threads', async (t) => {
  const storage = await openMemoryStorage({
    memoryDatabase: { canonicalPath: ':memory:', storageFormat: 1, allowProvision: true },
    memoryData: { dataDir: '', eventDbPath: ':memory:' },
  } as MemoryHostPorts);
  t.after(() => storage.close());
  const { db } = storage;
  const thread = {
    id: 'owner-thread',
    title: 'Withdrawn title',
    participants: ['raga', 'coo'],
    backlogItemId: 'F012',
    lastActiveAt: 100,
  };
  const old = { ...thread, id: 'existing-outside-page' };
  for (const id of ['existing-outside-page', 'former-thread']) {
    db.prepare(
      "INSERT INTO evidence_docs(anchor,kind,status,title,source_hash,updated_at) VALUES (?,'thread','active',?,'unchanged','2026-12-10')",
    ).run('thread-' + id, id);
  }
  db.prepare(
    "INSERT INTO message_recall_index_suppressions(doc_anchor,passage_id,lease_id,state,prepared_at) VALUES (?,?,?,'committed','2026-12-10')",
  ).run('thread-owner-thread', 'msg-recalled', 'lease');
  const message = (id: string, content: string): OwnerThreadIndexMessage => ({
    id,
    content,
    timestamp: 100,
  });
  const lines = [
    message('recalled', 'Withdrawn source'),
    { ...message('briefing', 'Excluded briefing'), origin: 'briefing' as const },
    { ...message('approved', 'Approved base'), contentBlocks: [{ type: 'text' as const, text: 'Approved block' }] },
  ];
  const refresh = createOwnedThreadIndexRefresh(storage, {
    async list() {
      return [thread];
    },
    async has(id) {
      return id === old.id;
    },
    async messages() {
      return lines;
    },
  });
  const guard = { async assertCurrent() {} };
  const first = await refresh(guard);
  assert.equal(first.docsIndexed, 1);
  assert.equal(first.docsSkipped, 0);
  assert.equal(
    db.prepare("SELECT title FROM evidence_docs WHERE anchor='thread-owner-thread'").pluck().get(),
    'Thread owner-thread',
  );
  assert.equal(
    db.prepare("SELECT summary FROM evidence_docs WHERE anchor='thread-owner-thread'").pluck().get(),
    '[user] Approved base\nApproved block',
  );
  assert.deepEqual(
    db.prepare("SELECT passage_id FROM evidence_passages WHERE doc_anchor='thread-owner-thread'").pluck().all(),
    ['msg-approved'],
  );
  assert.equal(db.prepare("SELECT 1 FROM evidence_docs WHERE anchor='thread-former-thread'").get(), undefined);
  assert.ok(db.prepare("SELECT 1 FROM evidence_docs WHERE anchor='thread-existing-outside-page'").get());
  const repeated = await refresh(guard);
  assert.equal(repeated.docsIndexed, 0);
  assert.equal(repeated.docsSkipped, 1);
  lines.unshift(message('long-message', 'a'.repeat(2989) + '\u{1F63C}tail'));
  thread.lastActiveAt += 1;
  assert.equal((await refresh(guard)).docsIndexed, 1);
  const compact = db.prepare<[], string>("SELECT summary FROM evidence_docs WHERE anchor='thread-owner-thread'").pluck().get();
  assert.equal(compact, '[user] ' + 'a'.repeat(2989) + '...');
  await assert.rejects(
    refresh({
      async assertCurrent() {
        throw new Error('owner revoked');
      },
    }),
    /owner revoked/,
  );
});

test('archive backfill joins legacy text chunks and checkpoints only a complete authorized revision', async (t) => {
  const storage = await openMemoryStorage({
    memoryDatabase: { canonicalPath: ':memory:', storageFormat: 1, allowProvision: true },
    memoryData: { dataDir: '', eventDbPath: ':memory:' },
  } as MemoryHostPorts);
  t.after(() => storage.close());
  const threadId = 'owner-archive';
  const anchor = 'thread-' + threadId;
  const { db } = storage;
  db.prepare(
    "INSERT INTO evidence_docs(anchor,kind,status,title,updated_at) VALUES (?,'thread','active','Origin','2026-12-10')",
  ).run(anchor);
  db.prepare(
    "INSERT INTO evidence_passages(doc_anchor,passage_id,content,speaker,position,created_at) VALUES (?,'transcript-original','old private witness','coo',10004,'2026-12-10')",
  ).run(anchor);
  const descriptor = {
    threadId,
    sessionId: 'old-session',
    catId: 'coo',
    createdAt: 100,
    updatedAt: 110,
    status: 'sealed' as const,
    scope: 'home' as const,
    revision: 'old-stat-fingerprint',
  };
  let changed = true;
  let reads = 0;
  const backfill = createOwnedThreadArchiveBackfill(storage, {
    async listSessionArchives(input) {
      assert.deepEqual(input, { threadId, limit: 50 });
      return [descriptor, { ...descriptor, sessionId: 'still-live', status: 'active' }];
    },
    async readSessionArchive(input) {
      assert.equal(input.threadId, threadId);
      assert.equal(input.sessionId, descriptor.sessionId);
      assert.equal(input.revision, descriptor.revision);
      assert.equal(input.limit, 100);
      reads++;
      if (input.cursor) {
        assert.deepEqual(input.cursor, { eventNo: 7 });
        return changed
          ? { status: 'changed' }
          : {
              status: 'ready',
              events: [
                { kind: 'text', content: ' world', t: 108, eventNo: 12, invocationId: 'invocation' },
                { kind: 'text', content: 'No invocation', t: 109, eventNo: 13 },
              ],
            };
      }
      return {
        status: 'ready',
        events: [
          { kind: 'text', content: 'Hello', t: 101, eventNo: 2, invocationId: 'invocation' },
          {
            kind: 'assistant',
            content: 'Separate finalized shape remains out of legacy raw index',
            t: 103,
            eventNo: 7,
          },
        ],
        next: { eventNo: 7 },
      };
    },
  });
  assert.ok(backfill);
  const pass = async () => {};
  await backfill(threadId, pass);
  assert.equal(db.prepare('SELECT COUNT(*) FROM transcript_backfill_files').pluck().get(), 0);
  assert.equal(db.prepare('SELECT COUNT(*) FROM evidence_passages').pluck().get(), 1);
  changed = false;
  await backfill(threadId, pass);
  assert.deepEqual(
    db.prepare('SELECT passage_id AS id,content,speaker,position FROM evidence_passages ORDER BY position').all(),
    [
      { id: 'transcript-original', content: 'old private witness', speaker: 'coo', position: 10004 },
      { id: 'transcript-invocation', content: 'Hello world', speaker: 'coo', position: 10005 },
      { id: 'transcript-old-session-noninv', content: 'No invocation', speaker: 'coo', position: 10006 },
    ],
  );
  assert.equal(
    db
      .prepare('SELECT fingerprint FROM transcript_backfill_files WHERE file_path=?')
      .pluck()
      .get(threadId + '/coo/old-session/events.jsonl'),
    descriptor.revision,
  );
  await backfill(threadId, pass);
  assert.equal(reads, 4);
});

test('shared default and owner-indexed system threads retain public metadata and only the current owner archive', async (t) => {
  const storage = await openMemoryStorage({
    memoryDatabase: { canonicalPath: ':memory:', storageFormat: 1, allowProvision: true },
    memoryData: { dataDir: '', eventDbPath: ':memory:' },
  } as MemoryHostPorts);
  t.after(() => storage.close());
  const { db } = storage;
  const row = (id: string, createdBy: string) => ({
    id,
    createdBy,
    title: 'Visible ' + id,
    lastActiveAt: 100,
    createdAt: 90,
    deepLinkUrl: 'thread/' + id,
    projectRef: 'default',
    preferredCats: [],
    featureRefs: ['F175'],
    storedContext: { participants: ['owner-cat'], summary: 'Unscoped legacy rollup' },
  });
  const rows = [row('default', 'system'), row('operations', 'system'), row('foreign', 'different-owner')];
  db.prepare(
    "INSERT INTO evidence_docs(anchor,kind,status,title,summary,source_hash,updated_at) VALUES ('thread-default','thread','active','Old title','Unscoped old aggregate','old-summary','2026-12-10')",
  ).run();
  db.prepare(
    "INSERT INTO thread_curation_state(owner_user_id,thread_id,provider_identity,summary_revision,directory_line) VALUES ('owner','default','provider','old-summary','Old retained rollup')",
  ).run();
  db.prepare(
    "INSERT INTO evidence_passages(doc_anchor,passage_id,content,position,created_at) VALUES ('thread-default','transcript-unscoped','Unscoped old transcript',10000,'2026-12-10')",
  ).run();
  db.prepare(
    "INSERT INTO transcript_backfill_files(file_path,fingerprint) VALUES ('default/owner-cat/session/events.jsonl','shared-revision')",
  ).run();
  const source = createOwnedThreadIndexSource(
    {
      async list(options) {
        assert.equal(options?.includeStoredContext, true);
        return options?.threadIds ? rows.filter(({ id }) => options.threadIds?.includes(id)) : rows;
      },
      async getCats(threadId) {
        assert.ok(['default', 'operations'].includes(threadId));
        return {
          participants: [
            { catId: 'owner-cat', displayName: 'Owner cat', aliases: [], lastMessageAt: 100, messageCount: 1 },
          ],
          routableNow: [],
          routableNotJoined: [],
          notRoutable: [],
        };
      },
      async readMessages() {
        throw new Error('Shared stored messages cannot be read');
      },
    },
    'owner',
  );
  const archived: string[] = [];
  const archive = createOwnedThreadArchiveBackfill(storage, {
    async listSessionArchives({ threadId }) {
      archived.push(threadId);
      if (threadId !== 'default') return [];
      return [
        {
          threadId,
          sessionId: 'session',
          catId: 'owner-cat',
          createdAt: 90,
          updatedAt: 100,
          status: 'sealed',
          scope: 'home',
          revision: 'shared-revision',
        },
      ];
    },
    async readSessionArchive({ threadId }) {
      assert.equal(threadId, 'default');
      return {
        status: 'ready',
        events: [{ kind: 'text', content: 'Current owner archive', t: 100, eventNo: 1, invocationId: 'allowed' }],
      };
    },
  });
  const refresh = createOwnedThreadIndexRefresh(storage, source, archive);
  const guard = { async assertCurrent() {} };
  const result = await refresh(guard);
  assert.equal(result.docsIndexed, 2);
  assert.deepEqual(result.metadataOnly, ['default', 'operations']);
  assert.deepEqual(archived, ['default', 'operations']);
  assert.deepEqual(
    db.prepare("SELECT summary,provenance_source FROM evidence_docs WHERE anchor='thread-default'").get(),
    { summary: null, provenance_source: 'shared_thread_directory' },
  );
  assert.equal(
    db.prepare("SELECT title FROM evidence_docs WHERE anchor='thread-operations'").pluck().get(),
    'Visible operations',
  );
  assert.deepEqual(
    db.prepare("SELECT content FROM evidence_passages WHERE doc_anchor='thread-default'").pluck().all(),
    ['Current owner archive'],
  );
  assert.equal(db.prepare("SELECT 1 FROM evidence_docs WHERE anchor='thread-foreign'").get(), undefined);
  assert.equal((await refresh(guard)).docsIndexed, 0);
  assert.deepEqual(
    db.prepare("SELECT content FROM evidence_passages WHERE doc_anchor='thread-default'").pluck().all(),
    ['Current owner archive'],
  );
});

test('incremental thread queue keeps a newer request made during refresh', async (t) => {
  const storage = await openMemoryStorage({
    memoryDatabase: { canonicalPath: ':memory:', storageFormat: 1, allowProvision: true },
    memoryData: { dataDir: '', eventDbPath: ':memory:' },
  } as MemoryHostPorts);
  t.after(() => storage.close());
  const assertCurrent = async () => undefined;
  const signal = new AbortController().signal;
  const addressed: Array<string | undefined> = [];
  let writes = 0;
  const refresh = createOwnedThreadIndexRefresh(storage, {
    async list(threadId) {
      addressed.push(threadId);
      if (addressed.length === 1) await queue.mark('owner-thread', assertCurrent);
      return [{ id: 'owner-thread', title: 'Scoped', participants: [], lastActiveAt: 100 }];
    },
    has: async () => true,
    messages: async () => [{ id: 'source-id', content: 'Scoped message', timestamp: 100 }],
  });
  const queue = createThreadIndexQueue(storage, refresh, () => { writes++; });
  await queue.mark('owner-thread', assertCurrent);
  assert.deepEqual(await queue.flush(signal, assertCurrent), { refreshed: 1 });
  const pending = storage.db.prepare('SELECT thread_id FROM thread_index_pending').pluck();
  assert.deepEqual(pending.all(), ['owner-thread']);
  assert.deepEqual(await queue.flush(signal, assertCurrent), { refreshed: 1 });
  assert.deepEqual(pending.all(), []);
  assert.deepEqual(addressed, ['owner-thread', 'owner-thread']);
  assert.equal(writes, 2);
  assert.equal(storage.db.prepare("SELECT count(*) FROM evidence_passages WHERE doc_anchor='thread-owner-thread'").pluck().get(), 1);
});

test('private startup catch-up resumes its interrupted scan after reopening and does not double-index', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'memory-index-reopen-'));
  const location = join(root, 'evidence.sqlite');
  const open = () => openMemoryStorage({
    memoryDatabase: { canonicalPath: location, storageFormat: 1, allowProvision: true },
    memoryData: { dataDir: root, eventDbPath: ':memory:' },
  } as MemoryHostPorts);
  let storage = await open();
  t.after(async () => {
    await storage.close();
    await rm(root, { recursive: true, force: true });
  });
  const assertCurrent = async () => undefined;
  const interrupted = new AbortController();
  let enter: () => void = () => undefined;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const source = {
    list: async () => [{ id: 'owner-thread', title: 'Recovered source', participants: [], lastActiveAt: 100 }],
    has: async () => true,
    messages: async () => [{ id: 'source', content: 'Previously accepted content', timestamp: 100 }],
  };
  const refresh = createOwnedThreadIndexRefresh(storage, {
    ...source,
    async messages() {
      enter();
      await new Promise<void>((resolve) => interrupted.signal.addEventListener('abort', () => resolve(), { once: true }));
      return source.messages();
    },
  });
  const before = createThreadIndexQueue(storage, refresh);
  await before.requestCatchUp(assertCurrent);
  const job = before.flush(interrupted.signal, assertCurrent);
  await entered;
  interrupted.abort();
  await assert.rejects(job, { name: 'AbortError' });
  assert.ok(storage.db.prepare("SELECT 1 FROM embedding_meta WHERE key='thread_index_catch_up'").get());
  assert.equal(storage.db.prepare('SELECT count(*) FROM evidence_passages').pluck().get(), 0);
  await storage.close();

  storage = await open();
  const reopened = createOwnedThreadIndexRefresh(storage, source);
  const recovered = createThreadIndexQueue(storage, reopened);
  await recovered.flush(new AbortController().signal, assertCurrent);
  assert.equal(storage.db.prepare("SELECT 1 FROM embedding_meta WHERE key='thread_index_catch_up'").get(), undefined);
  assert.equal(storage.db.prepare("SELECT content FROM evidence_passages WHERE passage_id='msg-source'").pluck().get(), 'Previously accepted content');
  const scan = await reopened({ assertCurrent });
  assert.deepEqual([scan.docsIndexed, scan.docsSkipped], [0, 1]);
  assert.equal(storage.db.prepare('SELECT count(*) FROM evidence_passages').pluck().get(), 1);
});
