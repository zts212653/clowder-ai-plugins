import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { captureVectorSource, commitVectorSource } from '@clowder-ai/plugin-memory-contract/vector-source';
import { vectorGenerationTables } from '@clowder-ai/plugin-memory-contract/vector-source-invalidation';
import type { PluginThreadHost } from '@clowder-ai/plugin-sdk';
import Database from 'better-sqlite3';
import { createEvidenceReader } from '../src/operations/evidence-database.js';
import { EntityRegistryStore } from '../src/entity/EntityRegistry.js';
import { applyThreadIndexWrite, applyThreadRecallIndexWrite } from '../src/operations/index-threads.js';
import { createOwnedThreadIndexRefresh } from '../src/operations/owned-thread-index-refresh.js';
import { historyUnpublishedHold, initializeThreadRecallCheckpoint, reconcileOwnedThreadRecalls } from '../src/operations/owned-thread-recall-recovery.js';

test('restart removes offline-recalled content, finalizes interrupted claims and holds uncertain coordinates', async (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(await readFile(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  const storage = { db, async runWrite<T>(work: () => T | Promise<T>) { return work(); } };
  const threads = ['offline', 'committed', 'live', 'unavailable', ...Array.from({ length: 33 }, (_, index) => 'healthy-' + index)];
  for (const thread of threads) {
    db.prepare("INSERT INTO evidence_docs(anchor,kind,title,status,summary,updated_at) VALUES (?,'thread',?,'active',?,'today')")
      .run('thread-' + thread, 'Title ' + thread, 'Summary ' + thread);
    db.prepare("INSERT INTO evidence_passages(doc_anchor,passage_id,content,created_at) VALUES (?, 'msg-source', ?, 'today')")
      .run('thread-' + thread, 'Body ' + thread);
  }
  applyThreadIndexWrite(db, { kind: 'aliases' });
  const canonicalRevision = 'f'.repeat(64);
  db.prepare("UPDATE evidence_docs SET source_hash=? WHERE anchor='thread-unavailable'").run(canonicalRevision);
  const duplicate = 'fixture-lease-1';
  for (const threadId of ['committed', 'live', 'unavailable']) {
    assert.equal(applyThreadRecallIndexWrite(db, { kind: 'prepare', threadId, messageId: 'source', leaseId: duplicate }), true);
  }
  const secondMessage = 'second-' + 'x'.repeat(85);
  db.prepare("INSERT INTO evidence_passages(doc_anchor,passage_id,content,created_at) VALUES ('thread-unavailable', ?, 'Second hidden body', 'today')")
    .run('msg-' + secondMessage);
  const refreshMentions = t.mock.method(EntityRegistryStore.prototype, 'refreshMentions');
  const withdrawn = new Set(['offline', 'committed']);
  const observed: string[] = [];
  const history: NonNullable<PluginThreadHost['history']> = async (threadId, request) => {
    assert.equal(request?.kind, 'inspect');
    assert.ok(request?.kind === 'inspect');
    assert.equal(request.visibilityOnly, true);
    observed.push(threadId + '/' + request.messageId);
    const visibility = withdrawn.has(threadId) ? 'recalled'
      : threadId !== 'unavailable' ? 'published'
      : request.messageId === secondMessage ? 'queued' : undefined;
    return { kind: 'inspect', published: visibility === 'published', message: null, visibility };
  };
  initializeThreadRecallCheckpoint(db);
  const evidence = createEvidenceReader(db);
  const filters = {
    kind: undefined,
    excludeSessionAndThread: false,
    threadAnchor: undefined,
    dateFrom: undefined,
    dateTo: undefined,
    includePullOnly: false,
    includeBackstop: false,
  };
  assert.deepEqual(evidence.exactAnchor('thread-offline', filters), []);
  assert.deepEqual(evidence.passagesByKeys([{ docAnchor: 'thread-offline', passageId: 'msg-source' }], filters), []);
  const startedAt = new Date(Date.now() + 1000).toISOString();
  await reconcileOwnedThreadRecalls(storage, history, undefined, undefined, startedAt);
  assert.equal(evidence.exactAnchor('thread-offline', filters)[0]?.summary, '');
  assert.equal(evidence.exactAnchor('thread-healthy-32', filters)[0]?.summary, 'Summary healthy-32');
  assert.deepEqual(new Set(observed), new Set([...threads.map((threadId) => threadId + '/source'), 'unavailable/' + secondMessage]));
  assert.equal(observed.length, threads.length + 1);
  assert.equal(
    refreshMentions.mock.calls.filter(({ arguments: [anchors] }) => anchors?.includes('thread-unavailable')).length,
    1,
  );
  assert.deepEqual(
    db.prepare('SELECT doc_anchor,state FROM message_recall_index_suppressions ORDER BY doc_anchor').all(),
    [
      { doc_anchor: 'thread-committed', state: 'committed' },
      { doc_anchor: 'thread-offline', state: 'committed' },
      { doc_anchor: 'thread-unavailable', state: 'prepared' },
      { doc_anchor: 'thread-unavailable', state: 'prepared' },
    ],
  );
  for (const hidden of ['offline', 'committed', 'unavailable']) {
    assert.equal(db.prepare('SELECT content FROM evidence_passages WHERE doc_anchor=?').pluck().get('thread-' + hidden), undefined);
    assert.equal(db.prepare('SELECT summary FROM evidence_docs WHERE anchor=?').pluck().get('thread-' + hidden), '');
  }
  assert.equal(db.prepare('SELECT content FROM evidence_passages WHERE doc_anchor=?').pluck().get('thread-live'), 'Body live');
  assert.equal(db.prepare('SELECT summary FROM evidence_docs WHERE anchor=?').pluck().get('thread-live'), 'Summary live');
  assert.equal(db.prepare('SELECT content FROM evidence_passages WHERE doc_anchor=?').pluck().get('thread-healthy-32'), 'Body healthy-32');

  const titleAlias = db.prepare<[string], string>("SELECT alias FROM doc_aliases WHERE doc_anchor=? AND source='doc-title'").pluck();
  assert.equal(titleAlias.get('thread-live'), 'Title live');
  assert.equal(titleAlias.get('thread-unavailable'), undefined);

  const snapshots = db.prepare<[], string>("SELECT doc_source_hash FROM message_recall_index_snapshots WHERE doc_anchor='thread-unavailable'")
    .pluck().all();
  assert.equal(snapshots.length, 2);
  assert.ok(snapshots.includes(canonicalRevision));
  assert.ok(snapshots.every((revision) => revision.length <= 128));

  assert.deepEqual(
    db.prepare("SELECT DISTINCT lease_id FROM message_recall_index_suppressions WHERE state='prepared'").pluck().all(),
    [historyUnpublishedHold],
  );
  observed.length = 0;
  await reconcileOwnedThreadRecalls(storage, history, undefined, undefined, startedAt);
  assert.deepEqual(observed, []);

  // A later canonical publication supplies fresh content. Releasing the historical hold cannot clear a live lease.
  const competingThread = 'unavailable';
  applyThreadRecallIndexWrite(db, { kind: 'prepare', threadId: competingThread, messageId: secondMessage, leaseId: 'real-lease' });
  const refresh = createOwnedThreadIndexRefresh(storage, {
    async list() {
      return [{ id: competingThread, title: 'Live title', participants: [], lastActiveAt: 1 }];
    },
    async has() { return true; },
    async messages() {
      return [{ id: 'source', content: 'Fresh published body', timestamp: 1 },
        { id: secondMessage, content: 'Still fenced by live lease', timestamp: 2 }];
    },
  });
  await refresh({ threadId: competingThread, async assertCurrent() {} });
  const indexed = db.prepare("SELECT content FROM evidence_passages WHERE doc_anchor='thread-unavailable' ORDER BY passage_id").pluck();
  assert.deepEqual(indexed.all(), ['Fresh published body']);
  assert.deepEqual(
    db.prepare("SELECT lease_id FROM message_recall_index_suppressions WHERE doc_anchor='thread-unavailable' ORDER BY lease_id").pluck().all(),
    [historyUnpublishedHold, 'real-lease'],
  );
  applyThreadRecallIndexWrite(db, { kind: 'release', threadId: competingThread, messageId: secondMessage, leaseId: 'real-lease' });
  assert.deepEqual(indexed.all(), ['Fresh published body']);
  await refresh({ threadId: competingThread, async assertCurrent() {} });
  assert.deepEqual(indexed.all(), ['Still fenced by live lease', 'Fresh published body']);

  applyThreadRecallIndexWrite(db, { kind: 'prepare', threadId: 'healthy-1', messageId: 'source', leaseId: 'abort-lease' });
  const canceled = new AbortController();
  await assert.rejects(
    reconcileOwnedThreadRecalls(storage, async () => {
      canceled.abort();
      return { kind: 'inspect', published: false, visibility: 'recalled', message: null };
    }, canceled.signal, undefined, startedAt),
    { name: 'AbortError' },
  );
  assert.equal(db.prepare('SELECT content FROM evidence_passages WHERE doc_anchor=?').pluck().get('thread-healthy-0'), 'Body healthy-0');
});

test('F264 freezes derived titles and rejects stale encoder output across competing leases', async (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(await readFile(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  const threadId = 'competing';
  const anchor = 'thread-' + threadId;
  const title = 'Saffron historical title';
  const messageId = 'source';
  const passageId = 'msg-' + messageId;
  db.prepare("INSERT INTO evidence_docs(anchor,kind,title,status,summary,updated_at) VALUES (?,'thread',?,'active',?,'today')")
    .run(anchor, title, 'Private summary');
  db.prepare("INSERT INTO evidence_passages(doc_anchor,passage_id,content,created_at) VALUES (?, ?, ?, 'today')")
    .run(anchor, passageId, 'Private passage');
  applyThreadIndexWrite(db, { kind: 'aliases' });
  const titleAlias = () => db.prepare("SELECT alias FROM doc_aliases WHERE doc_anchor=? AND alias=?").get(anchor, title);
  assert.ok(titleAlias());
  const privateTitle = () => db.prepare('SELECT title FROM evidence_docs WHERE anchor=?').pluck().get(anchor);

  const recall = (kind: 'prepare' | 'release' | 'finalize', leaseId: string) =>
    db.transaction(() => applyThreadRecallIndexWrite(db, { kind, threadId, messageId, leaseId })).immediate();
  assert.equal(recall('prepare', 'rolled-back'), true);
  assert.equal(titleAlias(), undefined);
  assert.equal(privateTitle(), 'Thread competing');
  assert.equal(recall('release', 'rolled-back'), true);
  assert.ok(titleAlias());
  assert.equal(privateTitle(), title);

  const documentStamp = captureVectorSource(db, 'documents', anchor);
  const passageStamp = captureVectorSource(db, 'passages', JSON.stringify([anchor, passageId]));
  assert.ok(documentStamp && passageStamp);
  assert.equal(recall('prepare', 'winning'), true);
  assert.equal(recall('prepare', 'competing'), true);
  assert.equal(recall('finalize', 'winning'), true);
  assert.equal(recall('release', 'competing'), false);
  assert.equal(privateTitle(), 'Thread competing');
  assert.equal(titleAlias(), undefined);
  assert.equal(db.prepare('SELECT 1 FROM evidence_passages WHERE doc_anchor=? AND passage_id=?').get(anchor, passageId), undefined);

  const noWrite = { tables: vectorGenerationTables(), upsert: () => assert.fail('stale vector was published') };
  const model = { modelId: 'fixture', modelRev: '1', dim: 1 };
  assert.equal(commitVectorSource(db, noWrite, documentStamp, new Float32Array([1]), model), false);
  assert.equal(commitVectorSource(db, noWrite, passageStamp, new Float32Array([1]), model), false);
  assert.notEqual(captureVectorSource(db, 'documents', anchor)?.revisionHash, documentStamp.revisionHash);
});
