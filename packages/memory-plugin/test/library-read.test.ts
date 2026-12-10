import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { type LibraryCollectionReadMount, libraryReadOutputSchemas } from '@clowder-ai/plugin-memory-contract/library';
import Database from 'better-sqlite3';

import { memorySqliteBinding } from '../dist/open-memory-storage.js';
import { createLibraryRead } from '../dist/operations/library-read.js';

const actor = {
  userId: 'owner',
  catId: 'user',
  threadId: 'default',
  invocationId: 'test',
  ownerAuthProvenance: 'strict' as const,
  async assertCurrent() {},
};
const openRead = (catalog: Parameters<typeof createLibraryRead>[0], docsRoot: string) => {
  const perform = createLibraryRead(catalog, join(docsRoot, 'markers'));
  return (value: unknown) => perform(value, actor);
};

test('library reads mounted older journals and keeps an unavailable collection visible', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'memory-library-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const path = join(root, 'library.sqlite');
  const db = new Database(path, { nativeBinding: memorySqliteBinding() });
  db.exec(
    'CREATE TABLE evidence_docs(anchor TEXT, title TEXT, kind TEXT, status TEXT, updated_at TEXT);' +
    'CREATE TABLE edges(from_anchor TEXT, to_anchor TEXT);' +
    "INSERT INTO edges VALUES ('note-1', 'missing');",
  );
  const insert = db.prepare('INSERT INTO evidence_docs VALUES(?, ?, ?, ?, ?)');
  for (let index = 1; index <= 21; index++) {
    insert.run('note-' + index, 'Legacy note ' + index, 'lesson', 'active', '2026-12-' + String(index).padStart(2, '0'));
  }
  db.close();
  const project: LibraryCollectionReadMount = {
    manifest: { id: 'project:cat-cafe', kind: 'project', displayName: 'Project', sensitivity: 'internal', indexPolicy: {} },
    sqlitePath: path,
    defaultTarget: true,
  };
  const global: LibraryCollectionReadMount = {
    manifest: { id: 'global:methods', kind: 'global', displayName: 'Global', sensitivity: 'public' },
    defaultTarget: false,
  };
  const dispatch = openRead({
    visible(_userId, _privateAccess, collectionId) {
      return collectionId === 'project:former' ? [project] :
        [project, global].filter(({ manifest }) => !collectionId || manifest.id === collectionId);
    },
  }, root);
  const catalog = libraryReadOutputSchemas['library.catalog'].parse(await dispatch({ operation: 'library.catalog', input: {} }));
  const first = catalog.collections[0];
  assert.equal(first.overview?.docCount, 21);
  assert.equal(first.health?.orphanedAnchorCount, 1);
  assert.equal(first.overview?.recentAnchors[0].anchor, 'note-21');
  assert.equal(catalog.collections[1].overview, null);
  const page = await dispatch({ operation: 'library.page_overview', input: {} });
  assert.deepEqual(page, {
    collections: [
      { id: 'project:cat-cafe', name: 'Project', kind: 'project', visibility: 'internal', status: 'active', readStatus: 'ready', docCount: 21, lastDocumentUpdatedAt: '2026-12-21' },
      { id: 'global:methods', name: 'Global', kind: 'global', visibility: 'public', status: 'active', readStatus: 'unavailable', docCount: null, lastDocumentUpdatedAt: null },
    ],
    defaultTargetCollectionId: 'project:cat-cafe',
  });
  for (const ineligible of [
    [{ ...project, manifest: { ...project.manifest, status: 'archived' } }],
    [{ ...project, sqlitePath: undefined }],
    [{ ...project, sqlitePath: join(root, 'missing.sqlite') }],
    [project, { ...project, manifest: { ...project.manifest, id: 'project:another' } }],
    [{ ...project, defaultTarget: false }],
  ]) {
    const read = openRead({ visible() { return ineligible; } }, root);
    assert.equal(libraryReadOutputSchemas['library.page_overview'].parse(
      await read({ operation: 'library.page_overview', input: {} }),
    ).defaultTargetCollectionId, null);
  }
  assert.deepEqual(await dispatch({ operation: 'library.documents', input: { collectionId: 'project:former', offset: 20 } }), {
    collectionId: 'project:former',
    groups: [{ kind: 'lesson', count: 21, hasMore: false, documents: [
      { anchor: 'note-1', title: 'Legacy note 1', status: 'active', updatedAt: '2026-12-01' },
    ] }],
  });
  assert.deepEqual(await dispatch({ operation: 'library.read', input: { collectionId: 'domain:missing' } }),
    { status: 404, error: 'Collection "domain:missing" not found' });
});


test('Library feed returns only visible candidate coordinates, preserves state, and omits raw sources', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'memory-library-feed-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const markers = join(root, 'markers');
  mkdirSync(markers);
  const write = (id: string, status: string, fields = '') => writeFileSync(
    join(markers, id + '.yaml'),
    'id: ' + id + '\nstatus: ' + status + '\nsource: raw source ref\ncreated_at: 2026-10-03\n' +
      fields + 'content: |\n  Visible thread_fixture conversation\n',
  );
  write('scoped-owner', 'captured', 'source_collection_id: domain:mine\n');
  write('scoped-other', 'captured', 'source_collection_id: domain:other\n');
  write('unscoped-private', 'captured', 'source_sensitivity: private\n');
  write('unscoped-restricted', 'captured', 'source_sensitivity: restricted\n');
  write('unscoped-internal', 'captured', 'source_sensitivity: internal\n');
  write('legacy', 'captured');
  write('approved', 'approved');
  const dispatch = openRead({
    visible() {
      return [{
        manifest: { id: 'domain:mine', kind: 'domain', displayName: '我的资料', sensitivity: 'private', root: '/secret/root' },
        defaultTarget: false,
      }];
    },
  }, root);
  const result = libraryReadOutputSchemas['library.feed'].parse(await dispatch({ operation: 'library.feed', input: {} }));
  assert.deepEqual(result.pending.map(({ id }) => id).sort(), ['legacy', 'scoped-owner', 'unscoped-internal']);
  const mine = result.pending.find(({ id }) => id === 'scoped-owner');
  assert.ok(mine);
  assert.equal(mine.sourceCollectionId, 'domain:mine');
  assert.equal(mine.sourceVisibility, 'private');
  assert.equal(mine.collectionName, '我的资料');
  assert.equal(mine.content, 'Visible 来源对话 conversation');
  assert.deepEqual(result.processed.map(({ id, state }) => [id, state]), [['approved', '已批准 · 收录结果没有记录']]);
  assert.doesNotMatch(JSON.stringify(result), /thread_fixture|raw source ref|secret\/root/);
});
