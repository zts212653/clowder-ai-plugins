import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { PluginActionContext } from '@clowder-ai/plugin-sdk';
import Database from 'better-sqlite3';
import { createOwnedLibraryCatalog } from '../src/library/owned-library-catalog.js';
import { createKnowledgeFeed } from '../dist/operations/knowledge-feed.js';

const schema = readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8');
const owner = 'owner';
const PROJECT = 'project:cat-cafe';
const TARGET = 'research:target';
const PRIVATE = 'world:private';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'memory-knowledge-'));
  const docsRoot = join(root, 'docs');
  const externalRoot = join(root, 'collection');
  const markers = join(docsRoot, 'markers');
  const externalDb = join(root, 'library', 'research-target', 'evidence.sqlite');
  for (const directory of [externalRoot, markers, dirname(externalDb)]) mkdirSync(directory, { recursive: true });
  const db = new Database(':memory:');
  db.exec(
    'CREATE TABLE evidence_docs(anchor TEXT PRIMARY KEY,source_path TEXT); CREATE TABLE summary_segments(candidates TEXT)',
  );
  const parentDb = join(root, 'library', 'domain-parent', 'evidence.sqlite');
  mkdirSync(dirname(parentDb), { recursive: true });
  new Database(parentDb).close();
  const indexed = new Database(externalDb);
  indexed.exec(schema);
  const base = {
    id: TARGET,
    kind: 'research',
    root: externalRoot,
    displayName: 'External',
    ownerUserId: owner,
    sensitivity: 'internal',
    scannerLevel: 1,
    reviewPolicy: { authorityCeiling: 'validated', requireOwnerApproval: true },
  };
  const privateTarget = { ...base, id: PRIVATE, kind: 'world', sensitivity: 'private' };
  const registry = (replace: Record<string, unknown> = {}) =>
    writeFileSync(
      join(root, 'library', 'collections.json'),
      JSON.stringify([
        { ...base, ...replace },
        privateTarget,
        { ...base, id: 'domain:parent', kind: 'domain', root: docsRoot },
      ]),
    );
  registry();
  const marker = (id: string, fields = '', body = 'Verified knowledge') => {
    const file = join(markers, id + '.yaml');
    writeFileSync(
      file,
      'id: ' +
        id +
        '\nstatus: needs_review\nsource: local\ncreated_at: 2026-12-08\n' +
        fields +
        'content: |\n  ' +
        body +
        '\n',
    );
    return file;
  };
  const catalog = createOwnedLibraryCatalog(
    {
      db,
      data: { dataDir: root, eventDbPath: ':memory:', projectIndex: { docsRoot, ownerUserId: owner } },
    },
    { projectDisplayName: 'Project' },
  );
  if (!catalog) assert.fail();
  let projectIndexFails = false;
  const feed = createKnowledgeFeed(
    db,
    { docsRoot, markersDirectory: join(docsRoot, 'markers'), ownerUserId: owner, catalog },
    async ([file], check) => {
      await check();
      if (projectIndexFails) throw new Error('project scanner offline');
      const anchor = /^anchor: (lesson-[a-z]+)$/m.exec(readFileSync(file, 'utf8'))?.[1];
      if (!anchor) assert.fail();
      db.prepare('INSERT OR REPLACE INTO evidence_docs VALUES (?,?)').run(anchor, relative(docsRoot, file));
    },
    async (work) => work(),
  );
  t.after(async () => {
    await feed.close();
    db.close();
    indexed.close();
    rmSync(root, { force: true, recursive: true });
  });
  const actor = {
    userId: owner,
    catId: 'user',
    invocationId: 'test',
    threadId: 'default',
    ownerAuthProvenance: 'strict' as const,
    async assertCurrent() {},
  };
  const call = (operation: string, input = {}, ctx: Partial<PluginActionContext> = {}) =>
    feed.dispatch({ operation, input }, { ...actor, ...ctx });
  return {
    root,
    docsRoot,
    externalRoot,
    externalDb,
    indexed,
    db,
    marker,
    registry,
    call,
    failProject: () => {
      projectIndexFails = true;
    },
  };
}

const denied = { status: 404, error: 'Candidate or target unavailable' };
test('knowledge read and project approval preserve local owner scope, status, and index readback', async (t) => {
  const f = fixture(t);
  const sample = f.marker('sample');
  f.marker('private', 'source_collection_id: ' + PRIVATE + '\n');
  f.db.exec(
    'INSERT INTO summary_segments VALUES (\'[{"kind":"decision"},{"kind":"method"},{"kind":"other"}]\'), (\'invalid\')',
  );
  assert.deepEqual(await f.call('knowledge.stats', {}, { userId: 'other' }), {
    status: 403,
    error: 'The configured owner is required',
  });
  assert.deepEqual(await f.call('knowledge.stats', {}, { ownerAuthProvenance: 'unknown' }), {
    pending: 1,
    settled: 0,
    total: 1,
  });
  const initial = await f.call('knowledge.feed');
  assert.deepEqual('stats' in initial && initial.stats, { decisions: 1, lessons: 0, methods: 1, total: 3 });
  assert.deepEqual(await f.call('knowledge.approve', { markerId: 'private' }), {
    status: 400,
    error: 'targetCollectionId required for private/restricted source markers',
  });
  const unconfirmed = await f.call('knowledge.approve', { markerId: 'private', targetCollectionId: PROJECT });
  assert.ok('error' in unconfirmed && unconfirmed.error === 'visibility-widening requires confirmation');
  const approved = await f.call('knowledge.approve', { markerId: 'sample', targetCollectionId: PROJECT });
  assert.ok('materialized' in approved && approved.materialized?.reindexed);
  assert.match(
    readFileSync(approved.materialized.outputPath, 'utf8'),
    /materialized_from: sample[\s\S]+Verified knowledge/,
  );
  assert.match(readFileSync(sample, 'utf8'), /status: materialized/);
  assert.deepEqual(await f.call('knowledge.stats'), { pending: 1, settled: 1, total: 2 });
  assert.deepEqual(await f.call('knowledge.undo', { markerId: 'sample' }), {
    status: 'needs_review',
    markerId: 'sample',
  });
  assert.deepEqual(await f.call('knowledge.reject', { markerId: 'sample' }), {
    status: 'rejected',
    markerId: 'sample',
  });
});

test('knowledge external approval enforces exact source and target policy and writes the owned legacy scanner rows', async (t) => {
  const f = fixture(t);
  const original = f.marker('external', 'source_collection_id: ' + PRIVATE + '\nsource_sensitivity: private\n');
  f.marker('invalid', 'source_collection_id: ' + PRIVATE + '\nsource_sensitivity: legacy-unknown\n');
  const input = { markerId: 'external', targetCollectionId: TARGET };
  assert.deepEqual(await f.call('knowledge.approve', { ...input, targetCollectionId: 'research:absent' }), denied);
  assert.deepEqual(
    await f.call('knowledge.approve', {
      markerId: 'invalid',
      targetCollectionId: TARGET,
      confirmVisibilityWidening: true,
    }),
    { status: 400, error: 'visibility-widening blocked: unrecognized source sensitivity "legacy-unknown"' },
  );
  f.registry({ status: 'archived' });
  assert.deepEqual(await f.call('knowledge.approve', { ...input, confirmVisibilityWidening: true }), {
    status: 409,
    error: 'Target collection is archived: ' + TARGET,
  });
  f.registry();
  const blocked = await f.call('knowledge.approve', input);
  assert.ok('error' in blocked && blocked.error === 'visibility-widening requires confirmation');
  assert.match(readFileSync(original, 'utf8'), /status: needs_review/);
  const approved = await f.call('knowledge.approve', { ...input, confirmVisibilityWidening: true });
  assert.ok('materialized' in approved && approved.materialized?.reindexed);
  const file = join(f.externalRoot, 'lessons', 'lesson-external.md');
  const body = readFileSync(file, 'utf8');
  assert.equal(approved.materialized.outputPath, file);
  assert.match(body, /target_collection: research:target\nsource_collection: world:private/);
  const saved = f.indexed.prepare('SELECT anchor,kind,source_hash AS digest,authority FROM evidence_docs').get();
  assert.deepEqual(saved, {
    anchor: TARGET + ':lesson-external',
    kind: 'lesson',
    digest: createHash('sha256').update(body).digest('hex'),
    authority: 'validated',
  });
  const retry = await f.call('knowledge.approve', { ...input, confirmVisibilityWidening: true });
  assert.ok('materialized' in retry && retry.materialized?.reindexed);
  assert.equal(retry.materialized.outputPath, join(f.externalRoot, 'lessons', 'lesson-external-2.md'));
});

test('hidden intake cannot mutate markers or protected targets from a non-direct browser session', async (t) => {
  const f = fixture(t);
  const privateMarker = f.marker('hidden', 'source_collection_id: ' + PRIVATE + '\n');
  const publicMarker = f.marker('public');
  const weak = { ownerAuthProvenance: 'unknown' } as const;
  for (const operation of ['knowledge.approve', 'knowledge.reject', 'knowledge.undo'])
    assert.deepEqual(await f.call(operation, { markerId: 'hidden' }, weak), denied);
  assert.deepEqual(
    await f.call('knowledge.approve', { markerId: 'public', targetCollectionId: PRIVATE }, weak),
    denied,
  );
  for (const file of [privateMarker, publicMarker]) assert.match(readFileSync(file, 'utf8'), /status: needs_review/);
  assert.deepEqual(await f.call('knowledge.reject', { markerId: 'hidden' }), {
    status: 'rejected',
    markerId: 'hidden',
  });
});

test('default and canonical parent use project indexing while scanner failure still retains the marker result', async (t) => {
  const f = fixture(t);
  for (const name of ['simple', 'parent', 'offline', 'declined']) f.marker(name);
  for (const [markerId, targetCollectionId] of [
    ['simple', undefined],
    ['parent', 'domain:parent'],
  ] as const) {
    const response = await f.call('knowledge.approve', { markerId, targetCollectionId });
    assert.ok('materialized' in response && response.materialized?.reindexed);
  }
  f.failProject();
  const offline = await f.call('knowledge.approve', { markerId: 'offline', targetCollectionId: PROJECT });
  assert.ok('materialized' in offline && offline.materialized?.reindexed === false);
  assert.equal(offline.materialized.reindexError, 'project scanner offline');
  f.registry({ exclude: ['lessons/**'] });
  const declined = await f.call('knowledge.approve', { markerId: 'declined', targetCollectionId: TARGET });
  assert.ok('materialized' in declined && declined.materialized?.reindexed === false);
  assert.match(declined.materialized.reindexError ?? '', /Scanner declined/);
});
