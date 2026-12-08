import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import { createKnowledgeFeed } from '../src/operations/knowledge-feed.js';

test('knowledge feed keeps owner-scoped marker history and project approval, undo and index readback', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'clowder-knowledge-'));
  const docsRoot = join(root, 'docs');
  const markerFile = join(docsRoot, 'markers', 'sample.yaml');
  const privateFile = join(docsRoot, 'markers', 'private.yaml');
  const materialized = join(docsRoot, 'lessons', 'lesson-sample.md');
  const db = new Database(':memory:');
  mkdirSync(dirname(markerFile), { recursive: true });
  const marker = 'id: sample\nstatus: needs_review\nsource: local\ncreated_at: 2026-12-08\ntarget_kind: lesson\ncontent: |\n  Verified knowledge\n';
  writeFileSync(markerFile, marker, 'utf8');
  writeFileSync(privateFile, marker.replace('id: sample', 'id: private').replace('content: |', 'source_collection_id: world:diary\ncontent: |'), 'utf8');
  db.exec(`
    CREATE TABLE summary_segments (candidates TEXT);
    INSERT INTO summary_segments VALUES ('[{"kind":"decision"},{"kind":"method"},{"kind":"other"}]');
    INSERT INTO summary_segments VALUES ('invalid');
    CREATE TABLE evidence_docs (anchor TEXT PRIMARY KEY, source_path TEXT);
  `);
  let userId = 'other';
  const feed = createKnowledgeFeed(db, {
    async caller() { return { userId, viewer: { type: 'user' }, threadId: 'thread', invocationId: 'test' }; },
    async assertCurrent() {},
  }, { docsRoot, dataDir: root, ownerUserId: 'owner' }, async (paths, assertCurrent) => {
    await assertCurrent();
    db.prepare('INSERT INTO evidence_docs VALUES (?, ?)').run('lesson-sample', relative(docsRoot, paths[0]!));
  });
  t.after(async () => {
    await feed.close();
    db.close();
    rmSync(markerFile);
    rmSync(privateFile);
    rmSync(materialized, { force: true });
    try { rmdirSync(dirname(materialized)); } catch {}
    rmdirSync(dirname(markerFile));
    rmdirSync(docsRoot);
    rmdirSync(root);
  });
  assert.deepEqual(await feed.dispatch({ operation: 'knowledge.stats', input: {} }),
    { status: 403, error: 'The configured owner is required' });
  userId = 'owner';
  const initial = await feed.dispatch({ operation: 'knowledge.feed', input: {} });
  assert.deepEqual('stats' in initial && initial.stats, { decisions: 1, lessons: 0, methods: 1, total: 3 });
  assert.deepEqual(await feed.dispatch({ operation: 'knowledge.approve', input: { markerId: 'private' } }),
    { status: 400, error: 'targetCollectionId required for private/restricted source markers' });
  const blocked = await feed.dispatch({ operation: 'knowledge.approve', input: { markerId: 'private', targetCollectionId: 'project:cat-cafe' } });
  assert.equal(blocked.status, 400);
  const approval = await feed.dispatch({ operation: 'knowledge.approve', input: { markerId: 'sample', targetCollectionId: 'project:cat-cafe' } });
  assert.deepEqual(approval, {
    status: 'approved',
    markerId: 'sample',
    targetCollectionId: 'project:cat-cafe',
    materialized: { markerId: 'sample', outputPath: materialized, anchor: 'lesson-sample', committed: false,
      reindexed: true, reindexError: undefined },
  });
  assert.match(readFileSync(materialized, 'utf8'), /materialized_from: sample[\s\S]+Verified knowledge/);
  assert.deepEqual(await feed.dispatch({ operation: 'knowledge.stats', input: {} }), { pending: 1, settled: 1, total: 2 });
  assert.deepEqual(await feed.dispatch({ operation: 'knowledge.undo', input: { markerId: 'sample' } }),
    { status: 'needs_review', markerId: 'sample' });
  assert.deepEqual(await feed.dispatch({ operation: 'knowledge.reject', input: { markerId: 'sample' } }),
    { status: 'rejected', markerId: 'sample' });
});
