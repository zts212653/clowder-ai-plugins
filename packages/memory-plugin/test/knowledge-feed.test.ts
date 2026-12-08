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
  let directOwner = true;
  const feed = createKnowledgeFeed(db, {
    async caller() { return { userId, privateOwnerAccess: directOwner, viewer: { type: 'user' }, threadId: 'thread', invocationId: 'test' }; },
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
  directOwner = false;
  assert.deepEqual(await feed.dispatch({ operation: 'knowledge.stats', input: {} }), { pending: 1, settled: 0, total: 1 });
  const remoteFeed = await feed.dispatch({ operation: 'knowledge.feed', input: {} });
  assert.ok('needsReview' in remoteFeed && remoteFeed.needsReview?.every((item) => item.id !== 'private'));
  directOwner = true;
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

test('knowledge approval preserves external target policy, exact file paths and scanner results', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'clowder-knowledge-external-'));
  const docsRoot = join(root, 'docs');
  const externalRoot = join(root, 'external');
  const markers = join(docsRoot, 'markers');
  mkdirSync(markers, { recursive: true });
  mkdirSync(externalRoot);
  const db = new Database(':memory:');
  const markerIds = ['external', 'same', 'declined'];
  for (const id of markerIds) {
    writeFileSync(join(markers, id + '.yaml'), [
      'id: ' + id, 'status: needs_review', 'source: local', 'created_at: 2026-12-08',
      'target_kind: lesson', 'source_collection_id: source:private', 'content: |', '  Verified material',
    ].join('\n') + '\n', 'utf8');
  }
  const lessons = join(externalRoot, 'lessons');
  let indexed: string[] = [];
  let catalogAvailable = true;
  let availableStore = true;
  let sourceKnown = true;
  let state = 'active';
  let targetSensitivity: 'private' | 'internal' = 'internal';
  const feed = createKnowledgeFeed(db, {
    async caller() { return { userId: 'owner', viewer: { type: 'user' }, threadId: '', invocationId: 'owner-test' }; },
    async assertCurrent() {},
  }, { docsRoot, dataDir: root, ownerUserId: 'owner' }, async () => { throw new Error('project scanner invoked for external target'); }, {
    async describeApprovalCollections(input) {
      assert.equal(input.sourceCollectionId, 'source:private');
      return {
        catalogAvailable,
        ...(sourceKnown ? { sourceSensitivity: 'private' as const } : {}),
        ...(input.targetCollectionId === 'external:warehouse' ? {
          target: {
            id: input.targetCollectionId, sensitivity: targetSensitivity, status: state,
            root: externalRoot, hasStore: availableStore, defaultTarget: false,
          },
        } : {}),
      };
    },
    async indexApprovedDocument(input) {
      assert.equal(input.collectionId, 'external:warehouse');
      assert.match(input.relativePath, /^lessons\/lesson-(external|same|declined)\.md$/);
      const generated = readFileSync(join(externalRoot, input.relativePath), 'utf8');
      assert.match(generated, /target_collection: external:warehouse\nsource_collection: source:private/);
      indexed.push(input.anchor);
      return { status: input.anchor === 'lesson-declined' ? 'declined' : 'indexed' };
    },
  });
  t.after(async () => {
    await feed.close();
    db.close();
    for (const id of markerIds) {
      rmSync(join(markers, id + '.yaml'));
      rmSync(join(lessons, 'lesson-' + id + '.md'), { force: true });
    }
    try { rmdirSync(lessons); } catch {}
    for (const directory of [markers, docsRoot, externalRoot, root]) rmdirSync(directory);
  });
  const approve = (markerId: string, confirmVisibilityWidening = false, targetCollectionId: string | undefined = 'external:warehouse') =>
    feed.dispatch({ operation: 'knowledge.approve', input: { markerId, targetCollectionId, confirmVisibilityWidening } });
  catalogAvailable = false;
  assert.deepEqual(await approve('external'), { status: 400, error: 'Collection catalog unavailable' });
  catalogAvailable = true;
  assert.deepEqual(await approve('external', false, 'missing'), { status: 400, error: 'Unknown target collection: missing' });
  state = 'archived';
  assert.deepEqual(await approve('external', true), { status: 409, error: 'Target collection is archived: external:warehouse' });
  state = 'active';
  availableStore = false;
  assert.deepEqual(await approve('external', true), { status: 400, error: 'Target collection store unavailable: external:warehouse' });
  availableStore = true;
  sourceKnown = false;
  assert.deepEqual(await approve('external', true), { status: 400, error: 'Source collection sensitivity is unavailable' });
  sourceKnown = true;
  const denied = await approve('external');
  assert.ok('error' in denied && denied.error === 'visibility-widening requires confirmation');
  assert.deepEqual(indexed, []);
  const approved = await approve('external', true);
  assert.ok('materialized' in approved && approved.materialized?.reindexed);
  assert.equal(approved.materialized?.outputPath, join(lessons, 'lesson-external.md'));
  targetSensitivity = 'private';
  const same = await approve('same');
  assert.ok('materialized' in same && same.materialized?.reindexed);
  const declined = await approve('declined');
  assert.ok('materialized' in declined && declined.materialized?.reindexed === false);
  assert.match(declined.materialized.reindexError ?? '', /Scanner declined/);
  assert.deepEqual(indexed, ['lesson-external', 'lesson-same', 'lesson-declined']);
});

test('registered browser writes deny hidden sources and targets before any marker transition', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'clowder-knowledge-acl-'));
  const docsRoot = join(root, 'docs');
  const markers = join(docsRoot, 'markers');
  mkdirSync(markers, { recursive: true });
  const file = (id: string) => join(markers, id + '.yaml');
  const content = (id: string, source = '') =>
    'id: ' + id + '\nstatus: needs_review\nsource: local\ncreated_at: 2026-12-08\n' + source + 'content: |\n  Synthetic\n';
  const hidden = content('hidden', 'source_collection_id: world:private\nsource_sensitivity: private\n');
  const publicMarker = content('public');
  writeFileSync(file('hidden'), hidden);
  writeFileSync(file('public'), publicMarker);
  const db = new Database(':memory:');
  let direct = false;
  const feed = createKnowledgeFeed(db, {
    async caller() {
      return { userId: 'owner', viewer: { type: 'user' }, privateOwnerAccess: direct, threadId: 't', invocationId: 'i' };
    },
    async assertCurrent() {},
  }, { docsRoot, dataDir: root, ownerUserId: 'owner' }, async () => assert.fail('hidden write invokes indexer'), {
    async visibleSourceCollectionIds() {
      return direct ? ['world:private', 'project:cat-cafe'] : ['project:cat-cafe'];
    },
    async describeApprovalCollections() { return assert.fail('hidden approval looks up target'); },
    async indexApprovedDocument() { return assert.fail('hidden approval writes target'); },
  });
  t.after(async () => {
    await feed.close();
    db.close();
    rmSync(file('hidden'));
    rmSync(file('public'));
    rmdirSync(markers);
    rmdirSync(docsRoot);
    rmdirSync(root);
  });
  const denied = { status: 404, error: 'Candidate or target unavailable' };
  for (const operation of ['knowledge.approve', 'knowledge.reject', 'knowledge.undo']) {
    assert.deepEqual(await feed.dispatch({ operation, input: { markerId: 'hidden' } }), denied);
  }
  assert.deepEqual(await feed.dispatch({
    operation: 'knowledge.approve', input: { markerId: 'public', targetCollectionId: 'world:private' },
  }), denied);
  assert.equal(readFileSync(file('hidden'), 'utf8'), hidden);
  assert.equal(readFileSync(file('public'), 'utf8'), publicMarker);
  direct = true;
  assert.deepEqual(await feed.dispatch({ operation: 'knowledge.reject', input: { markerId: 'hidden' } }),
    { status: 'rejected', markerId: 'hidden' });
  assert.match(readFileSync(file('hidden'), 'utf8'), /status: rejected/);
});
