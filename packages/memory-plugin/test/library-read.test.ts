import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { type LibraryCollectionReadMount, libraryReadOutputSchemas } from '@clowder-ai/plugin-memory-contract/library';
import Database from 'better-sqlite3';

import { createLibraryRead } from '../dist/operations/library-read.js';
import { memorySqliteBinding } from '../dist/open-memory-storage.js';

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
  const dispatch = createLibraryRead({
    async mounts({ collectionId }) {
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
  assert.deepEqual(await dispatch({ operation: 'library.documents', input: { collectionId: 'project:former', offset: 20 } }), {
    collectionId: 'project:former',
    groups: [{ kind: 'lesson', count: 21, hasMore: false, documents: [
      { anchor: 'note-1', title: 'Legacy note 1', status: 'active', updatedAt: '2026-12-01' },
    ] }],
  });
  assert.deepEqual(await dispatch({ operation: 'library.read', input: { collectionId: 'domain:missing' } }),
    { status: 404, error: 'Collection "domain:missing" not found' });
});
