import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { libraryReadDispatchSchema, libraryReadOutputSchemas, type LibraryReadDispatch } from '@clowder-ai/plugin-memory-contract/library';
import Database from 'better-sqlite3';
import type { output } from 'zod';
import { createOwnedLibraryCatalog } from '../dist/library/owned-library-catalog.js';
import { createLibraryRead } from '../dist/operations/library-read.js';

const schema = readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8');
const owner = 'library-owner';
const stamp = '2026-12-09T01:00:00.000Z';
const date = '2026-01-01';

test('Library uses its own SQLite graph and recent indexes with safe cross-collection projection', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'owned-library-read-'));
  const docsRoot = join(root, 'docs');
  const library = join(root, 'library');
  mkdirSync(docsRoot, { recursive: true });
  const db = new Database(':memory:');
  db.exec(schema);
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const add = (store: Database.Database, anchor: string, title: string, kind: string, source: string, updated = stamp) =>
    store.prepare(`INSERT INTO evidence_docs(anchor,title,kind,status,source_path,updated_at)
      VALUES (?,?,?,'active',?,?)`).run(anchor, title, kind, source, updated);
  const rebuild = (store: Database.Database) => store.exec("INSERT INTO evidence_fts(evidence_fts) VALUES('rebuild')");
  add(db, 'F186', 'Project presentation', 'feature', 'features/F186.md');
  add(db, 'F200', 'Current harness', 'feature', 'features/F200.md', '2026-12-09T02:00:00.000Z');
  add(db, 'F301', 'Project duplicate', 'feature', 'features/F301.md', '2026-12-09T03:00:00.000Z');
  add(db, 'F404', 'Unusable file reference', 'feature', '../outside.md');
  db.prepare("UPDATE evidence_docs SET drill_down_json=? WHERE anchor='F404'").run(JSON.stringify({
    tool: 'cat_cafe_read_file_slice', params: { path: '../outside.md', startLine: 1 }, hint: 'unavailable',
  }));
  add(db, 'distilled:hide', 'Old internal distillation', 'lesson', 'methods/old.md', '2026-12-10T01:00:00.000Z');
  add(db, 'thread-thread_mine', 'Current owner thread', 'thread', 'threads/mine.md');
  add(db, 'thread-thread_foreign', 'Foreign thread body', 'thread', 'threads/foreign.md');
  rebuild(db);
  db.exec(`INSERT INTO edges (from_anchor,to_anchor,relation,from_collection_id,to_collection_id,edge_sensitivity,provenance) VALUES
     ('F186','F200','related_to','project:cat-cafe','project:cat-cafe','internal','manual'),
     ('F200','F301','wikilink','project:cat-cafe','world:public','internal','manual'),
     ('F186','thread-thread_foreign','wikilink','project:cat-cafe','project:cat-cafe','internal','manual'),
     ('F186','private:secret','related_to','project:cat-cafe','world:private','private','private provenance text'),
     ('F301','F186','related_to','world:public','project:cat-cafe','internal','manual');
  `);
  const manifests = (['public', 'private', 'archived'] as const).map((name) => ({
    id: 'world:' + name, kind: 'world', name, root: join(root, name), displayName: name,
    sensitivity: name === 'private' ? 'private' : 'public', status: name === 'archived' ? 'archived' : 'active',
    ...(name === 'private' ? { ownerUserId: owner } : {}),
    createdAt: '2026-12-09T00:00:00.000Z', updatedAt: stamp, indexPolicy: { autoRebuild: false },
    reviewPolicy: { authorityCeiling: 'validated', requireOwnerApproval: false },
  }));
  for (const mount of manifests) {
    const folder = join(library, mount.id.replace(':', '-'));
    mkdirSync(folder, { recursive: true });
    const collection = new Database(join(folder, 'evidence.sqlite'));
    try {
      collection.exec(schema);
      add(collection, mount.name === 'public' ? 'F301' : mount.name + ':secret',
        mount.name === 'public' ? 'Published shared reference' : 'Secret collection title', 'feature', 'reports/Shared Ref.md');
      rebuild(collection);
    } finally {
      collection.close();
    }
  }
  writeFileSync(join(library, 'collections.json'), JSON.stringify(manifests));

  const trajectory = db.prepare(`INSERT INTO task_trajectories
     (trajectory_id,invocation_id,thread_id,cat_id,task_context,files_read_json,files_modified_json,output_verified,created_at,updated_at)
     VALUES (?,?,?,'cat',?,'["read"]','["modified","other"]',?,?,?)`);
  const time = Date.parse(stamp);
  trajectory.run('personal', 'own-turn', 'thread_mine', 'Owner trajectory', 1, time, time);
  trajectory.run('shared', 'shared-turn', 'default', 'Admitted shared trajectory', 1, time + 1, time + 1);
  trajectory.run('foreign', 'foreign-turn', 'default', 'Foreign task context', 1, time + 2, time + 2);
  trajectory.run('unverified', 'unverified-turn', 'thread_mine', 'Pending task context', 0, time + 3, time + 3);

  const catalog = createOwnedLibraryCatalog({ db, data: { dataDir: root, eventDbPath: ':memory:', projectIndex: { docsRoot, ownerUserId: owner } } },
    { projectDisplayName: 'Project' });
  assert.ok(catalog);
  const read = createLibraryRead(catalog, join(root, 'markers'), {
    db,
    threads: {
      async list({ threadIds } = {}) {
        return ['thread_mine', 'default'].filter((id) => threadIds?.includes(id))
          .map((id) => ({ id, createdBy: id === 'default' ? 'system' : owner, deepLinkUrl: '/thread/' + id,
            title: id, createdAt: 0, lastActiveAt: 0, preferredCats: [], featureRefs: [] }));
      },
      async invocationBinding(id) {
        return id === 'shared-turn' ? { kind: 'owned', threadId: 'default' } : { kind: 'foreign' };
      },
    },
  });
  const caller = { userId: owner, catId: 'user', threadId: 'default', invocationId: 'library-read',
    ownerAuthProvenance: 'strict' as const, async assertCurrent() {} };
  const call = async <O extends LibraryReadDispatch['operation']>(
    operation: O, input: Extract<LibraryReadDispatch, { operation: O }>['input'],
  ): Promise<output<(typeof libraryReadOutputSchemas)[O]>> =>
    libraryReadOutputSchemas[operation].parse(await read({ operation, input }, caller)) as output<(typeof libraryReadOutputSchemas)[O]>;
  const graph = await call('library.graph', { anchor: 'F301', collection: 'world:public', depth: 0 });
  assert.equal(graph.nodes[0]?.title, 'Published shared reference');
  assert.deepEqual(graph.nodes[0]?.readRef, {
    kind: 'file', path: 'cat-cafe://collection/world%3Apublic/reports/Shared%20Ref.md', startLine: 1, endLine: 120,
  });
  const blocked = await call('library.graph', { anchor: 'private:secret', collection: 'world:private' });
  assert.deepEqual(blocked.nodes, []);
  assert.equal((await call('library.graph', { anchor: 'F404' })).nodes[0]?.readRef, undefined);
  assert.equal((await call('library.graph', { anchor: 'thread-thread_mine' })).center, 'thread-thread_mine');
  assert.deepEqual((await call('library.graph', { anchor: 'thread-thread_foreign' })).nodes, []);
  assert.doesNotMatch(JSON.stringify(await call('library.graph', { anchor: 'F186', depth: 1 })), /thread_foreign|Foreign thread body/);
  const exact = await call('library.graph.resolve', { query: 'f186', depth: 2, relations: ['related_to'] });
  assert.equal(exact.status, 'graph');
  assert.ok(exact.graph.nodes.some(({ anchor }) => anchor === 'F200'));
  assert.ok(exact.graph.nodes.some(({ anchor }) => anchor.startsWith('[redacted:')));
  assert.ok(exact.graph.edges.every(({ relation }) => relation === 'related_to'));
  assert.doesNotMatch(JSON.stringify(exact), /private:secret|private provenance text|Secret collection title/);
  const natural = await call('library.graph.resolve', { query: 'harness', depth: 1 });
  assert.equal(natural.status, 'candidates');
  assert.equal(natural.candidates[0]?.matchReason, 'title');
  const recent = await call('library.recent', { scope: 'docs', since: date, limit: 2 });
  assert.deepEqual(recent.items.map(({ source }) => source), ['project:cat-cafe', 'world:public']);
  assert.equal(recent.groups?.length, 2);
  const thread = await call('library.recent', { scope: 'threads', since: date, currentThreadId: 'another' });
  assert.deepEqual(thread.items.map((item) => [item.anchor, item.suggestedAction?.threadId]), [['thread-thread_mine', 'thread_mine']]);
  const verified = await call('library.recent', { scope: 'trajectories', since: date, verified: true });
  assert.deepEqual(verified.items.map(({ anchor, filesRead, filesModified }) => [anchor, filesRead, filesModified]),
    [['shared', 1, 2], ['personal', 1, 2]]);
  assert.deepEqual((await call('library.recent', { scope: 'trajectories', since: date, verified: true, limit: 1 }))
    .items.map(({ anchor }) => anchor), ['shared']);
  assert.match((await call('library.recent', { scope: 'memory', kinds: ['feature'], since: date })).nudge ?? '', /scope="docs"/);
  assert.equal(libraryReadDispatchSchema.safeParse({ operation: 'library.graph', input: { anchor: 'F186', callerCollections: ['world:private'] } }).success, false);
  assert.equal(libraryReadDispatchSchema.safeParse({ operation: 'library.recent', input: { since: '2026-11-01junk' } }).success, false);
  await assert.rejects(read({ operation: 'library.graph', input: { anchor: 'F186' } }, { ...caller, catId: 'cat' }), /read_access_denied/);
  assert.equal(db.prepare('SELECT COUNT(*) FROM task_trajectories').pluck().get(), 4);
});
