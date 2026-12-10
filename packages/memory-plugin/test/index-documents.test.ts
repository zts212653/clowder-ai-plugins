import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { captureVectorSource } from '@clowder-ai/plugin-memory-contract/vector-source';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { createMemoryPluginModule } from '../dist/plugin-entrypoint.js';
import { fakeKv, FIXTURE_MODEL, host, manifest, seedEvidenceDatabase, VECTOR_ONLY_ANCHOR } from './host-fixture.js';

test('document batches belong to the admitted Memory activation and preserve historical evidence', async () => {
  const root = await mkdtemp(join(tmpdir(), 'memory-index-writer-'));
  const path = join(root, 'evidence.sqlite');
  seedEvidenceDatabase(path);
  const nativeBinding = fileURLToPath(
    new URL(`../dist/native/${process.platform}-${process.arch}-abi${process.versions.modules}.node`, import.meta.url),
  );
  const reader = new Database(path, { nativeBinding });
  reader.exec('CREATE TABLE thread_curation_state(thread_id TEXT, summary_revision TEXT, directory_line TEXT)');
  reader.exec("UPDATE evidence_docs SET generalizable=1,first_indexed_at=42 WHERE anchor='F042'");
  const active = await createMemoryPluginModule().create(manifest).start(host(fakeKv().port, path, root));
  try {
    const item = { anchor: 'F042', kind: 'feature', status: 'active', title: 'Atomic indexing',
      authority: 'validated', sourcePath: 'features/F042.md', sourceHash: 'revision-two',
      updatedAt: '2026-11-30T00:00:00.000Z' };
    const request = (passages: string[]) => ({
      operation: 'index.documents.commit',
      input: { documents: [{ item, passages }] },
    });
    assert.deepEqual(await active.actions['memory.dispatch'](request(['first draft', 'removed next'])), { committed: ['F042'] });
    sqliteVec.load(reader);
    for (const suffix of ['', '_g1']) {
      const table = 'passage_vectors' + suffix;
      reader.exec('CREATE VIRTUAL TABLE ' + table + ' USING vec0(passage_key TEXT PRIMARY KEY, embedding float[2])');
      const insert = reader.prepare('INSERT INTO ' + table + ' VALUES (?, ?)');
      for (const key of ['md-0', 'md-1']) insert.run(JSON.stringify([item.anchor, key]), '[1, 0]');
      insert.run(JSON.stringify(['test:legacy-fixture-v0141', 'md-0']), '[1, 0]');
    }
    assert.deepEqual(await active.actions['memory.dispatch'](request(['published passage'])), { committed: ['F042'] });
    assert.deepEqual(reader.prepare('SELECT source_hash,generalizable,first_indexed_at FROM evidence_docs WHERE anchor=?').get(item.anchor),
      { source_hash: 'revision-two', generalizable: 1, first_indexed_at: 42 });
    assert.deepEqual(reader.prepare('SELECT passage_id,content FROM evidence_passages WHERE doc_anchor=?').all(item.anchor),
      [{ passage_id: 'md-0', content: 'published passage' }]);
    assert.equal(reader.prepare("SELECT count(*) FROM evidence_docs WHERE anchor='test:legacy-fixture-v0141'").pluck().get(), 1);
    for (const suffix of ['', '_g1']) {
      const table = 'passage_vectors' + suffix;
      assert.deepEqual(reader.prepare('SELECT passage_key FROM ' + table).pluck().all(),
        [JSON.stringify(['test:legacy-fixture-v0141', 'md-0'])]);
    }
  } finally {
    await active.stop({ reason: 'test' });
    reader.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('thread projection commits serialize revision checks on the activation writer', async () => {
  const root = await mkdtemp(join(tmpdir(), 'memory-thread-writer-'));
  const path = join(root, 'evidence.sqlite');
  seedEvidenceDatabase(path);
  const nativeBinding = fileURLToPath(
    new URL(`../dist/native/${process.platform}-${process.arch}-abi${process.versions.modules}.node`, import.meta.url),
  );
  const reader = new Database(path, { nativeBinding });
  reader.exec(`
    CREATE TABLE thread_curation_state(thread_id TEXT, summary_revision TEXT, directory_line TEXT);
    CREATE TABLE message_recall_index_suppressions(
      doc_anchor TEXT NOT NULL, passage_id TEXT NOT NULL, lease_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('prepared','committed')), prepared_at TEXT NOT NULL,
      committed_at TEXT, PRIMARY KEY(doc_anchor,passage_id,lease_id)
    );
    CREATE TABLE message_recall_index_snapshots(
      doc_anchor TEXT NOT NULL, passage_id TEXT NOT NULL, passage_content TEXT, passage_speaker TEXT,
      passage_position INTEGER, passage_created_at TEXT, doc_title TEXT, doc_summary TEXT,
      doc_source_hash TEXT, doc_updated_at TEXT, PRIMARY KEY(doc_anchor,passage_id)
    );
    CREATE TABLE entity_mention_pending_docs(doc_anchor TEXT);
    CREATE TABLE entity_registry(entity_id TEXT, status TEXT);
    CREATE TABLE entity_aliases(entity_id TEXT,alias TEXT,alias_norm TEXT,provenance_json TEXT);
    CREATE TABLE entity_mentions(entity_id TEXT,doc_anchor TEXT,passage_id TEXT,surface TEXT,surface_norm TEXT,
      source TEXT,provenance_json TEXT,created_at TEXT);
  `);
  const ports = host(fakeKv().port, path, root);
  const projectPorts = {
    ...ports,
    memoryData: { dataDir: root, eventDbPath: ':memory:', projectIndex: { ownerUserId: 'fixture-owner', docsRoot: root } },
  };
  const active = await createMemoryPluginModule().create(manifest).start(projectPorts);
  const changes = () => reader.prepare('SELECT total_changes()').pluck().get();
  const dispatch = (input: unknown) => active.actions['memory.dispatch']({ operation: 'index.threads.write', input });
  const item = {
    anchor: 'thread-thread1', kind: 'thread', status: 'active', title: 'Historical thread', authority: 'observed',
    sourcePath: 'threads/thread1', sourceHash: 'first', updatedAt: '2026-11-30T00:00:00.000Z',
  };
  try {
    const before = changes();
    const document = (sourceHash: string, expectedSourceHash: string | null) =>
      dispatch({ kind: 'document', threadId: 'thread1', item: { ...item, sourceHash }, expectedSourceHash, suppressed: [] });
    assert.deepEqual(await Promise.all([document('first', null), document('competing', null)]), [1, 0]);
    const row = (id: string) => ({ id, content: 'indexed history', speaker: 'user', position: 0, createdAt: item.updatedAt });
    reader.prepare("INSERT INTO message_recall_index_suppressions(doc_anchor,passage_id,lease_id,state,prepared_at) VALUES (?,?,'recall','prepared','2026-11-30')").run(item.anchor, 'msg-recalled');
    const afterSuppression = changes();
    assert.ok(Number(afterSuppression) > Number(before));
    assert.equal(await document('stale-suppression', 'first'), 0);
    assert.equal(await dispatch({ kind: 'messages', threadId: 'thread1', passages: [row('msg-keep'), row('msg-recalled')] }), 1);
    assert.deepEqual(reader.prepare('SELECT passage_id FROM evidence_passages WHERE doc_anchor=?').pluck().all(item.anchor), ['msg-keep']);
    assert.equal(reader.prepare('SELECT source_hash FROM evidence_docs WHERE anchor=?').pluck().get(item.anchor), 'first');
    assert.equal(changes(), afterSuppression);
    reader.prepare('INSERT INTO entity_mention_pending_docs VALUES (?)').run(item.anchor);
    await dispatch({ kind: 'mentions', threadId: 'thread1' });
    assert.equal(reader.prepare('SELECT count(*) FROM entity_mention_pending_docs').pluck().get(), 0);
  } finally {
    await active.stop({ reason: 'test' });
    reader.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('native vector publication rechecks the source revision in the activated writer', async () => {
  const root = await mkdtemp(join(tmpdir(), 'memory-vector-writer-'));
  const path = join(root, 'evidence.sqlite');
  seedEvidenceDatabase(path, true);
  const nativeBinding = fileURLToPath(
    new URL(`../dist/native/${process.platform}-${process.arch}-abi${process.versions.modules}.node`, import.meta.url),
  );
  const reader = new Database(path, { nativeBinding });
  reader.exec(`
    CREATE TABLE document_vector_sources(anchor TEXT PRIMARY KEY,source_hash TEXT,revision_hash TEXT);
    CREATE TABLE passage_vector_sources(passage_key TEXT PRIMARY KEY,revision_hash TEXT);
    CREATE TABLE document_vector_sources_g1(anchor TEXT PRIMARY KEY,source_hash TEXT,revision_hash TEXT);
    CREATE TABLE passage_vector_sources_g1(passage_key TEXT PRIMARY KEY,revision_hash TEXT);
    CREATE TABLE vector_generations(id TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,state TEXT NOT NULL);
    CREATE TABLE message_recall_index_suppressions(doc_anchor TEXT NOT NULL,passage_id TEXT NOT NULL,lease_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('prepared','committed')),prepared_at TEXT NOT NULL,committed_at TEXT,
      PRIMARY KEY(doc_anchor,passage_id,lease_id));
    CREATE TABLE message_recall_index_snapshots(doc_anchor TEXT NOT NULL,passage_id TEXT NOT NULL,passage_content TEXT,passage_speaker TEXT,
      passage_position INTEGER,passage_created_at TEXT,doc_title TEXT,doc_summary TEXT,doc_source_hash TEXT,doc_updated_at TEXT,
      PRIMARY KEY(doc_anchor,passage_id));
    CREATE TABLE entity_mention_pending_docs(doc_anchor TEXT PRIMARY KEY);

  `);
  const ports = {
    ...host(fakeKv().port, path, root),
    memoryData: { dataDir:root,eventDbPath:':memory:',projectIndex:{docsRoot:root,ownerUserId:'fixture-owner'} },
  };
  const active = await createMemoryPluginModule().create(manifest).start(ports);
  const dispatch = (source: NonNullable<ReturnType<typeof captureVectorSource>>) => {
    const { text: _text, ...stamp } = source;
    return active.actions['memory.dispatch']({
      operation:'index.vectors.commit',input:{model:FIXTURE_MODEL,vectors:[{...stamp,vector:[0,1,0,0]}]},
    });
  };
  try {
    const before = captureVectorSource(reader,'documents',VECTOR_ONLY_ANCHOR);
    assert.ok(before);
    const overwrite = reader.prepare('UPDATE evidence_docs SET summary=? WHERE anchor=?');
    overwrite.run('Derived input revised after encoding.',VECTOR_ONLY_ANCHOR);
    const after = captureVectorSource(reader,'documents',VECTOR_ONLY_ANCHOR);
    assert.ok(after);
    const changes = reader.prepare('SELECT total_changes()').pluck().get();
    assert.deepEqual(await Promise.all([dispatch(before),dispatch(after)]),[[false],[true]]);
    assert.equal(reader.prepare('SELECT revision_hash FROM document_vector_sources WHERE anchor=?').pluck().get(VECTOR_ONLY_ANCHOR),after.revisionHash);
    assert.equal(reader.prepare('SELECT total_changes()').pluck().get(),changes);
    const maintain = (input: unknown) => active.actions['memory.dispatch']({operation:'index.vectors.maintain',input});
    const shadow = {...FIXTURE_MODEL,generationId:'g1',representationFingerprint:'f'.repeat(64)};
    assert.equal(await maintain({kind:'initialize-shadow',model:shadow}),true);
    const {text:_text,...stamp}=after;
    assert.deepEqual(await active.actions['memory.dispatch']({
      operation:'index.vectors.commit',input:{model:shadow,vectors:[{...stamp,vector:[1,0,0,0]}]},
    }),[true]);
    const finish = {kind:'finish-shadow',generationId:'g1',fingerprint:shadow.representationFingerprint,sourceCutHash:'synthetic-cut'};
    assert.equal(await maintain({...finish,epoch:'stale'}),false);
    assert.equal(await maintain({...finish,epoch:'0'}),true);
    assert.equal(await maintain({kind:'repack',generationId:'g1'}),true);
    assert.equal(reader.prepare("SELECT state FROM vector_generations WHERE id='g1'").pluck().get(),'ready');
    assert.equal(reader.prepare("SELECT value FROM embedding_meta_g1 WHERE key='last_verified_source_cut_hash'").pluck().get(),'synthetic-cut');
    assert.equal(reader.prepare('SELECT total_changes()').pluck().get(),changes);

  } finally {
    await active.stop({ reason:'test' });
    reader.close();
    await rm(root,{recursive:true,force:true});
  }
});
