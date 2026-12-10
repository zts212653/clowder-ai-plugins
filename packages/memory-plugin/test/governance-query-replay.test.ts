import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type QueryReplaySourcePort, queryReplayResultSchema } from '@clowder-ai/plugin-memory-contract/governance';
import Database from 'better-sqlite3';
import { EVIDENCE_SCHEMA_V84 } from '../src/evidence-schema-v84.js';
import { createOwnedLibraryCatalog } from '../src/library/owned-library-catalog.js';
import { createOwnedEvidenceSearch } from '../src/operations/evidence-search.js';
import { createOwnedQueryReplay, dispatchQueryReplay } from '../src/operations/governance-query-replay.js';

const operation = (captureId: number) => ({ operation: 'f163.query_replay', input: { captureId } });

function fixture() {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE f163_logs (id INTEGER PRIMARY KEY, log_type TEXT, payload TEXT, created_at TEXT)');
  const insert = db.prepare(
    "INSERT INTO f163_logs (log_type, payload, created_at) VALUES (?, ?, '2026-01-10T00:00:00.000Z')",
  );
  const capture = (value: unknown, logType = 'search') =>
    Number(insert.run(logType, JSON.stringify(value)).lastInsertRowid);
  const caller = async () => ({ userId: 'owner', viewer: { type: 'user' as const }, threadId: '', invocationId: '' });
  const assertCurrent = async () => {};
  const dispatch = (id: number, source: QueryReplaySourcePort) =>
    dispatchQueryReplay(db, { caller, assertCurrent, ...source }, 'owner', operation(id));
  return { db, capture, caller, dispatch };
}

test('F163 replays recorded collection options and preserves ordered diffs and set Jaccard', async (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  const id = f.capture({
    query: 'captured lookup',
    scope: 'docs',
    dimension: 'collection',
    collections: ['project:fixture', 'world:owned'],
    limit: 3,
    resolverVersion: 'knowledge-discovery-v2',
    topKPerCollection: {
      'project:fixture': { anchors: ['A', 'B', 'A'], count: 3 },
      'world:owned': { anchors: ['C'], count: 1 },
    },
  });
  let admitted = false;
  const result = queryReplayResultSchema.parse(
    await f.dispatch(id, {
      async admitQueryReplay(input) {
        assert.deepEqual(input, { captureId: id });
        admitted = true;
        return true;
      },
      async resolveQueryReplay(input) {
        assert.equal(admitted, true);
        assert.deepEqual(input, {
          captureId: id,
          query: 'captured lookup',
          options: {
            scope: 'docs',
            dimension: 'collection',
            collections: ['project:fixture', 'world:owned'],
            limit: 3,
          },
          capturedCollectionIds: ['project:fixture', 'world:owned'],
        });
        return {
          status: 'ready',
          resolverVersion: 'knowledge-discovery-v2',
          collectionGroups: [
            { collectionId: 'project:fixture', anchors: ['B', 'D'] },
            { collectionId: 'global:methods', anchors: ['D', 'E'] },
          ],
        };
      },
    }),
  );
  assert.deepEqual(result, {
    captureId: id,
    capturedAt: '2026-01-10T00:00:00.000Z',
    query: 'captured lookup',
    params: { scope: 'docs', dimension: 'collection', collections: ['project:fixture', 'world:owned'] },
    resolverVersions: { captured: 'knowledge-discovery-v2', replayed: 'knowledge-discovery-v2', comparable: true },
    perCollection: [
      { collectionId: 'project:fixture', captured: 3, replayed: 2, overlap: ['B'], added: ['D'], removed: ['A', 'A'] },
      { collectionId: 'world:owned', captured: 1, replayed: 0, overlap: [], added: [], removed: ['C'] },
      { collectionId: 'global:methods', captured: 0, replayed: 2, overlap: [], added: ['D', 'E'], removed: [] },
    ],
    aggregated: {
      capturedAnchors: ['A', 'B', 'A', 'C'],
      replayedAnchors: ['B', 'D', 'D', 'E'],
      jaccardSimilarity: 0.2,
    },
  });
});

test('F163 denies unfenced captures before lookup and masks unauthorized collections', async () => {
  const f = fixture();
  const id = f.capture({ query: 'private', topKPerCollection: { 'world:private': { anchors: ['secret'] } } });
  const unavailable = await f.dispatch(id, {
    async admitQueryReplay() {
      return true;
    },
    async resolveQueryReplay() {
      return { status: 'unavailable' };
    },
  });
  assert.deepEqual(unavailable, { status: 503, error: 'KnowledgeResolver not available' });
  const missing = { status: 404, error: 'Capture ' + id + ' not found' };
  assert.deepEqual(
    await f.dispatch(id, {
      async admitQueryReplay() {
        return true;
      },
      async resolveQueryReplay() {
        return { status: 'forbidden' };
      },
    }),
    missing,
  );
  f.db.close();
  assert.deepEqual(
    await f.dispatch(id, {
      async admitQueryReplay() {
        return false;
      },
      async resolveQueryReplay() {
        assert.fail('unadmitted capture reached projection');
      },
    }),
    missing,
  );
  assert.deepEqual(
    await dispatchQueryReplay(
      f.db,
      {
        async caller() {
          return { ...(await f.caller()), userId: 'foreign' };
        },
        async assertCurrent() {
          assert.fail('unauthorized owner reached assertion');
        },
        async admitQueryReplay() {
          assert.fail('unauthorized owner reached admission');
        },
      },
      'owner',
      operation(id),
    ),
    { status: 403, error: 'The configured owner is required' },
  );
});

test('F163 preserves historical formats and prevents results crossing a stale activation', async (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  const noAnchors = f.capture({ query: 'older capture' });
  const oldCollection = f.capture({ query: 'older capture', topKPerCollection: { 'project:fixture': 3 } });
  const notSearch = f.capture({}, 'compress_apply');
  const emptyGroups = f.capture({ query: 'empty results', topKPerCollection: { 'project:fixture': { anchors: [] } } });
  const source = {
    async admitQueryReplay() {
      return true;
    },
    async resolveQueryReplay() {
      assert.fail('invalid capture reached projection');
    },
  };
  assert.deepEqual(await f.dispatch(noAnchors, source), {
    status: 422,
    error: 'Unsupported capture format: missing or empty topKPerCollection (captureId=' + noAnchors + ')',
  });
  assert.deepEqual(await f.dispatch(oldCollection, source), {
    status: 422,
    error:
      'Unsupported capture format: topKPerCollection entries must have anchors array (captureId=' + oldCollection + ')',
  });
  assert.deepEqual(await f.dispatch(notSearch, source), { status: 404, error: 'Capture ' + notSearch + ' not found' });

  const result = queryReplayResultSchema.parse(
    await f.dispatch(emptyGroups, {
      async admitQueryReplay() {
        return true;
      },
      async resolveQueryReplay() {
        return { status: 'ready', collectionGroups: [] };
      },
    }),
  );
  assert.deepEqual(result.resolverVersions, { captured: 'unknown', replayed: 'unknown', comparable: false });
  assert.equal(result.aggregated.jaccardSimilarity, 1);

  let current = true;
  await assert.rejects(
    dispatchQueryReplay(
      f.db,
      {
        caller: f.caller,
        async assertCurrent() {
          assert.equal(current, true);
        },
        async admitQueryReplay() {
          return true;
        },
        async resolveQueryReplay() {
          current = false;
          return { status: 'ready', collectionGroups: [] };
        },
      },
      'owner',
      operation(emptyGroups),
    ),
    /Expected values to be strictly equal/,
  );
});

test('F163 replays historical captures using the private indexed documents and current owner scope', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'memory-query-replay-'));
  const docsRoot = join(root, 'docs');
  mkdirSync(docsRoot);
  const db = new Database(':memory:');
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  db.exec(EVIDENCE_SCHEMA_V84);
  const unindexedCollection = 'research:not-indexed';
  const library = join(root, 'library');
  mkdirSync(library);
  writeFileSync(
    join(library, 'collections.json'),
    JSON.stringify([
      {
        id: unindexedCollection,
        name: 'not-indexed',
        kind: 'research',
        displayName: 'Unindexed collection',
        root: join(root, 'unindexed'),
        sensitivity: 'public',
        status: 'registered',
      },
    ]),
  );
  const ownerUserId = 'owner';
  const catalog = createOwnedLibraryCatalog(
    { db, data: { dataDir: root, projectIndex: { docsRoot, ownerUserId }, eventDbPath: ':memory:' } },
    { projectDisplayName: 'Replay Fixture' },
  );
  assert.ok(catalog);
  const replay = createOwnedQueryReplay(db, catalog, createOwnedEvidenceSearch({ db, catalog }));
  const actor = {
    userId: ownerUserId,
    catId: 'user',
    threadId: 'default',
    invocationId: 'owner-replay',
    ownerAuthProvenance: 'strict' as const,
    async assertCurrent() {},
  };
  const now = '2026-12-10T00:00:00.000Z';
  db.prepare(
    'INSERT INTO evidence_docs(anchor,kind,status,title,summary,source_path,authority,updated_at) VALUES (?,?,?,?,?,?,?,?)',
  ).run(
    'F163-fixture',
    'feature',
    'active',
    'Copper pendulum index',
    'Copper pendulum index',
    'index.md',
    'observed',
    now,
  );
  db.exec("INSERT INTO evidence_fts(evidence_fts) VALUES('rebuild')");
  const insert = db.prepare(
    "INSERT INTO f163_logs(log_type,variant_id,effective_flags,payload,created_at) VALUES ('search','fixture','{}',?,?)",
  );
  const capture = (collectionId: string) =>
    Number(
      insert.run(
        JSON.stringify({
          query: 'copper pendulum',
          scope: 'docs',
          dimension: 'collection',
          collections: [collectionId],
          limit: 3,
          resolverVersion: 'old-resolver',
          topKPerCollection: { [collectionId]: { anchors: ['F163-fixture', 'retired-anchor'], count: 2 } },
        }),
        now,
      ).lastInsertRowid,
    );
  const captureId = capture('project:cat-cafe');
  const result = queryReplayResultSchema.parse(await replay(operation(captureId), actor));
  assert.equal(result.captureId, captureId);
  assert.equal(result.query, 'copper pendulum');
  assert.notEqual(result.resolverVersions.replayed, 'unknown');
  assert.deepEqual(result.perCollection, [
    {
      collectionId: 'project:cat-cafe',
      captured: 2,
      replayed: 1,
      overlap: ['F163-fixture'],
      added: [],
      removed: ['retired-anchor'],
    },
  ]);
  assert.equal(result.aggregated.jaccardSimilarity, 0.5);
  const unindexed = catalog.visible(ownerUserId, true, unindexedCollection);
  assert.equal(unindexed.length, 1);
  assert.equal(unindexed[0]?.sqlitePath, undefined);
  const skippedCaptureId = Number(
    insert.run(
      JSON.stringify({
        query: 'copper pendulum',
        dimension: 'collection',
        collections: [unindexedCollection],
        topKPerCollection: { [unindexedCollection]: { anchors: [], count: 0 } },
      }),
      now,
    ).lastInsertRowid,
  );
  const skipped = queryReplayResultSchema.parse(await replay(operation(skippedCaptureId), actor));
  assert.deepEqual(skipped.perCollection, [
    { collectionId: unindexedCollection, captured: 0, replayed: 0, overlap: [], added: [], removed: [] },
  ]);
  assert.equal(skipped.aggregated.jaccardSimilarity, 1);
  const foreignCaptureId = capture('world:unknown');
  assert.deepEqual(await replay(operation(foreignCaptureId), actor), {
    status: 404,
    error: 'Capture ' + foreignCaptureId + ' not found',
  });
  assert.deepEqual(await replay(operation(captureId), { ...actor, userId: 'foreign' }), {
    status: 403,
    error: 'The configured owner is required',
  });
  assert.deepEqual(await replay(operation(captureId), { ...actor, ownerAuthProvenance: undefined }), {
    status: 403,
    error: 'The configured owner is required',
  });
});
