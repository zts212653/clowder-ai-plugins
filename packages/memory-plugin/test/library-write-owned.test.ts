import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { setImmediate as yieldTest } from 'node:timers/promises';
import { libraryWriteOperations } from '@clowder-ai/plugin-memory-contract/library';
import type { PluginActionContext } from '@clowder-ai/plugin-sdk';
import Database from 'better-sqlite3';
import { ProjectDocumentIndex } from '../dist/indexer/ProjectDocumentIndex.js';
import { installMemorySqlite } from '../dist/legacy-sqlite-import.js';
import { createOwnedLibraryCatalog } from '../dist/library/owned-library-catalog.js';
import { memorySqliteBinding, openMemoryStorage } from '../dist/open-memory-storage.js';
import { createLibraryRead } from '../dist/operations/library-read.js';
import { createLibraryWrite } from '../dist/operations/library-write.js';
import type { MemoryHostPorts } from '../src/host-port.js';

const schema = readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8');
const collectionId = 'research:archive-test';
const actor: PluginActionContext = {
  userId: 'owner',
  catId: 'user',
  invocationId: 'library-fixture',
  threadId: 'default',
  ownerAuthProvenance: 'strict',
  async assertCurrent() {},
};

test('startup Library discovery lets the evidence writer run and discards a changed mount before indexing', { timeout: 5000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'memory-library-startup-'));
  const install = join(root, 'install');
  const docsRoot = join(root, 'docs');
  const external = join(root, 'notes');
  mkdirSync(docsRoot);
  mkdirSync(external);
  writeFileSync(join(external, 'note.md'), '# External note\n\nAn indexable source.\n');
  const storage = await openMemoryStorage({
    memoryDatabase: { canonicalPath: ':memory:', storageFormat: 1, installPrivateSqlite: true },
    memoryData: { dataDir: root, eventDbPath: ':memory:', projectIndex: { docsRoot, ownerUserId: actor.userId } },
  } as MemoryHostPorts, install);
  t.after(async () => {
    await storage.close();
    rmSync(root, { recursive: true, force: true });
  });
  const catalog = createOwnedLibraryCatalog(storage, { projectDisplayName: 'Project' });
  assert.ok(catalog);
  const write = createLibraryWrite(catalog, storage.runWrite);
  const registered = await write({
    operation: 'library.register',
    input: { id: collectionId, kind: 'research', name: 'notes', displayName: 'Notes',
      root: external, scannerLevel: 0, sensitivity: 'internal' },
  }, actor);
  assert.ok('manifest' in registered);
  const index = catalog.documentScope(actor.userId, true, collectionId)?.sqlitePath;
  assert.ok(index);

  let entered!: () => void;
  let finish!: () => void;
  const scanning = new Promise<void>((resolve) => { entered = resolve; });
  const suspended = new Promise<void>((resolve) => { finish = resolve; });
  let checks = 0;
  const startup = catalog.rebuildOwnedCollection(actor.userId, collectionId, false, async () => {
    if (++checks === 2) {
      entered();
      await suspended;
    }
  }, false, storage.runWrite);
  await Promise.race([scanning, startup.then(() => assert.fail('startup rebuild did not scan the source'))]);
  let responded = false;
  const foreground = storage.runWrite(() => {
    const changed = catalog.setSensitivity(actor.userId, { collectionId, sensitivity: 'private' });
    responded = true;
    return changed;
  });
  try {
    await yieldTest();
    assert.equal(responded, true);
  } finally {
    finish();
  }
  assert.deepEqual(await foreground, { direction: 'narrowing', from: 'internal', to: 'private' });
  assert.deepEqual(await startup, { status: 409, error: 'Collection changed during rebuild' });
  const db = new Database(index, { readonly: true, nativeBinding: memorySqliteBinding() });
  try {
    assert.equal(db.prepare('SELECT count(*) FROM evidence_docs').pluck().get(), 0);
  } finally {
    db.close();
  }
  assert.equal(catalog.getSavedManifest(collectionId)?.status, 'registered');
  assert.deepEqual(await write({ operation: 'library.rebuild', input: { collectionId } }, actor), {
    indexed: 1, skipped: 0, blocked: false, secretFindings: [],
  });
});
test('restores an archived legacy index from a private copy and persists immediate archive visibility across reactivation', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'memory-library-archive-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const legacy = join(root, 'legacy');
  const install = join(root, 'installation');
  const docsRoot = join(legacy, 'docs');
  const external = join(legacy, 'research');
  const registry = join(legacy, 'library', 'collections.json');
  const archive = join(dirname(registry), 'archives', 'research-archive-test', 'evidence.sqlite');
  const privateRegistry = join(install, 'library', 'collections.json');
  const features = join(docsRoot, 'features');
  for (const path of [features, external, dirname(archive), dirname(privateRegistry)])
    mkdirSync(path, { recursive: true });
  writeFileSync(
    join(features, 'F123-fixture.md'),
    '---\nanchor: F123\n---\n# F123 Library project rebuild\n\nA document for the private index.\n',
  );
  const original = {
    id: collectionId,
    kind: 'research',
    displayName: 'Research',
    root: external,
    sensitivity: 'internal',
    status: 'archived',
    updatedAt: '2026-12-01T00:00:00Z',
  };
  writeFileSync(
    registry,
    JSON.stringify([
      original,
      {
        ...original,
        id: 'research:other',
        ownerUserId: 'other',
      },
      {
        ...original,
        id: 'research:missing',
      },
    ]),
  );
  const pendingArchive = { ...original, id: 'research:after-cutover', status: 'active' };
  writeFileSync(
    privateRegistry,
    JSON.stringify([
      {
        ...original,
        status: 'active',
        updatedAt: '2026-11-01T00:00:00Z',
        trace: 'preserve unknown metadata',
      },
      pendingArchive,
    ]),
  );
  const historical = new Database(archive, { nativeBinding: memorySqliteBinding() });
  historical.exec(schema);
  historical
    .prepare(`INSERT INTO evidence_docs
    (anchor,kind,status,title,updated_at,collection_id)
    VALUES ('archived-doc','feature','accepted','A saved research record',?,?)`)
    .run(new Date().toISOString(), collectionId);
  historical.close();

  const oldDb = readFileSync(archive);
  const oldRegistry = readFileSync(registry);
  const ports = {
    memoryDatabase: { canonicalPath: join(legacy, 'missing.sqlite'), storageFormat: 1, installPrivateSqlite: true },
    memoryData: { dataDir: legacy, eventDbPath: ':memory:', projectIndex: { docsRoot, ownerUserId: actor.userId } },
  } as MemoryHostPorts;
  const open = async () => {
    const storage = await openMemoryStorage(ports, install);
    const catalog = createOwnedLibraryCatalog(storage, { projectDisplayName: 'Project' });
    assert.ok(catalog);
    const read = createLibraryRead(catalog, join(install, 'markers'), { db: storage.db });
    const documents = new ProjectDocumentIndex(storage, ports.memoryData.projectIndex!);
    const write = createLibraryWrite(catalog, storage.runWrite, (collectionId, force, current) => {
      assert.equal(collectionId, 'project:cat-cafe');
      assert.equal(catalog.visible(actor.userId, true, 'project:cat-cafe')[0]?.manifest.status, 'indexing');
      return documents.rebuild(force, current);
    });
    return { storage, catalog, read, write, documents };
  };
  const transition = (operation: string, id = collectionId) => ({ operation, input: { collectionId: id } });
  const graph = { operation: 'library.graph', input: { anchor: 'archived-doc' } };
  const coldCutover = () =>
    installMemorySqlite(install, ports.memoryDatabase.canonicalPath, ports.memoryData.eventDbPath, ports.memoryData, {
      reconcileLibraryCatalog: true,
    });
  const beforeCutover = await open();
  try {
    assert.equal(beforeCutover.catalog.visible(actor.userId, true, collectionId)[0]?.manifest.status, 'active');
  } finally {
    await beforeCutover.documents.close();
    await beforeCutover.storage.close();
  }
  await coldCutover();
  const first = await open();
  try {
    assert.deepEqual(await first.read(graph, actor), { nodes: [], edges: [], depth: 1 });
    assert.deepEqual(
      await first.write(transition('library.unarchive'), { ...actor, ownerAuthProvenance: 'compatibility_fallback' }),
      { status: 403, error: 'Owner required' },
    );
    assert.deepEqual(await first.write(transition('library.unarchive'), { ...actor, userId: 'other' }), {
      status: 403,
      error: 'Owner required',
    });
    assert.deepEqual(await first.write(transition('library.unarchive', 'research:other'), actor), {
      status: 404,
      error: 'Collection "research:other" not found',
    });
    assert.deepEqual(await first.write(transition('library.unarchive', 'research:missing'), actor), {
      status: 503,
      error: 'Collection index unavailable for restoration',
    });
    assert.deepEqual(await first.write(transition('library.archive', 'project:cat-cafe'), actor), {
      status: 400,
      error: 'Cannot archive built-in collection "project:cat-cafe"',
    });
    await assert.rejects(
      first.write(transition('library.unarchive'), {
        ...actor,
        async assertCurrent() {
          throw new Error('authority revoked');
        },
      }),
      /authority revoked/,
    );
    assert.equal(first.catalog.documentScope(actor.userId, true, collectionId), undefined);

    assert.deepEqual(libraryWriteOperations, [
      'library.archive',
      'library.unarchive',
      'library.register',
      'library.sensitivity',
      'library.rebuild',
      'library.bind_dry_run',
    ]);
    const rebuild = { operation: 'library.rebuild', input: { collectionId: 'project:cat-cafe', force: true } };
    assert.deepEqual(await first.write(rebuild, { ...actor, userId: 'other' }), {
      status: 403,
      error: 'Owner required',
    });
    assert.deepEqual(await first.write(transition('library.rebuild'), actor), {
      status: 400,
      error: 'Archived collection must be restored before rebuild',
    });
    assert.deepEqual(await first.write(rebuild, actor), { indexed: 1, skipped: 0, blocked: false, secretFindings: [] });
    assert.equal(first.catalog.visible(actor.userId, true, 'project:cat-cafe')[0]?.manifest.status, 'active');
    const rebuilt = await first.read({ operation: 'library.graph', input: { anchor: 'F123' } }, actor);
    assert.match(JSON.stringify(rebuilt), /F123 Library project rebuild/);

    const restored = await first.write(transition('library.unarchive'), actor);
    assert.equal('manifest' in restored && restored.manifest?.status, 'registered');
    assert.match(readFileSync(join(install, 'library', 'collections.json'), 'utf8'), /preserve unknown metadata/);
    assert.match(JSON.stringify(await first.read(graph, actor)), /A saved research record/);
    const ownedFile = first.catalog.documentScope(actor.userId, true, collectionId)?.sqlitePath;
    assert.ok(ownedFile);
    assert.equal(relative(join(install, 'library', 'research-archive-test', 'evidence.sqlite'), ownedFile), '');
    const ownedDb = readFileSync(ownedFile);
    const archiveAgain = await first.write(transition('library.archive'), actor);
    assert.equal('manifest' in archiveAgain && archiveAgain.manifest?.status, 'archived');
    assert.equal(first.catalog.documentScope(actor.userId, true, collectionId), undefined);
    assert.deepEqual(readFileSync(ownedFile), ownedDb);
    assert.deepEqual(await first.read(graph, actor), { nodes: [], edges: [], depth: 1 });
  } finally {
    await first.documents.close();
    await first.storage.close();
  }
  assert.deepEqual(readFileSync(registry), oldRegistry);
  const lateLegacy = JSON.stringify([
    {
      ...pendingArchive,
      status: 'archived',
      updatedAt: '2026-12-02T00:00:00Z',
    },
  ]);
  writeFileSync(registry, lateLegacy);
  await coldCutover();
  const restarted = await open();
  try {
    assert.equal(restarted.catalog.visible(actor.userId, true, collectionId)[0]?.manifest.status, 'archived');
    assert.deepEqual(await restarted.read(graph, actor), { nodes: [], edges: [], depth: 1 });
    assert.equal(restarted.catalog.visible(actor.userId, true, pendingArchive.id)[0]?.manifest.status, 'active');
    const restored = await restarted.write(transition('library.unarchive'), actor);
    assert.equal('manifest' in restored && restored.manifest?.status, 'registered');
    assert.match(JSON.stringify(await restarted.read(graph, actor)), /A saved research record/);
  } finally {
    await restarted.documents.close();
    await restarted.storage.close();
  }

  assert.deepEqual(readFileSync(archive), oldDb);
  assert.equal(readFileSync(registry, 'utf8'), lateLegacy);
});
