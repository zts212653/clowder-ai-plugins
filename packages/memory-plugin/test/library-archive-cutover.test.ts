import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { libraryWriteResponses } from '@clowder-ai/plugin-memory-contract/library';
import type { PluginActionContext } from '@clowder-ai/plugin-sdk';
import Database from 'better-sqlite3';
import { installMemorySqlite } from '../dist/legacy-sqlite-import.js';
import { createOwnedLibraryCatalog } from '../dist/library/owned-library-catalog.js';
import { memorySqliteBinding, openMemoryStorage } from '../dist/open-memory-storage.js';
import { createOwnedEvidenceSearch } from '../dist/operations/evidence-search.js';
import { createLibraryRead } from '../dist/operations/library-read.js';
import { createLibraryWrite } from '../dist/operations/library-write.js';
import type { MemoryHostPorts } from '../src/host-port.js';

test('cold cutover adopts a late Host registration, then archive and restore share the private read catalog', async (t) => {
  const temp = mkdtempSync(join(tmpdir(), 'library-archive-cutover-'));
  const sessions: Array<() => Promise<void>> = [];
  t.after(async () => {
    for (const close of sessions) await close();
    rmSync(temp, { recursive: true, force: true });
  });
  const legacy = join(temp, 'legacy');
  const installation = join(temp, 'private');
  const docsRoot = join(legacy, 'docs');
  const external = join(legacy, 'shared-collection');
  const legacyRegistry = join(legacy, 'library', 'collections.json');
  const legacyIndex = join(dirname(legacyRegistry), 'research-late', 'evidence.sqlite');
  for (const path of [docsRoot, external, dirname(legacyIndex)]) mkdirSync(path, { recursive: true });
  writeFileSync(legacyRegistry, '[]');
  const actor: PluginActionContext = {
    userId: 'owner',
    catId: 'user',
    invocationId: 'archive-fixture',
    threadId: 'default',
    ownerAuthProvenance: 'strict',
    async assertCurrent() {},
  };
  const collectionId = 'research:late';
  const ports = {
    memoryDatabase: { canonicalPath: join(legacy, 'missing.sqlite'), storageFormat: 1, installPrivateSqlite: true },
    memoryData: { dataDir: legacy, eventDbPath: ':memory:', projectIndex: { docsRoot, ownerUserId: actor.userId } },
  } as MemoryHostPorts;
  const open = async (reconcileLibraryCatalog = false) => {
    const storage = await openMemoryStorage(ports, installation, { reconcileLibraryCatalog });
    sessions.push(() => storage.close());
    const catalog = createOwnedLibraryCatalog(storage, { projectDisplayName: 'Project' });
    assert.ok(catalog);
    const search = createOwnedEvidenceSearch({ catalog, db: storage.db });
    const read = createLibraryRead(catalog, join(installation, 'markers'), { db: storage.db });
    const write = createLibraryWrite(catalog, storage.runWrite);
    return {
      close: () => storage.close(),
      catalog,
      search: () =>
        search(
          {
            operation: 'search.evidence',
            input: {
              query: 'late-witness',
              options: { dimension: 'collection', collections: [collectionId], includeExpansion: false },
            },
          },
          actor,
        ),
      graph: () =>
        read({ operation: 'library.graph', input: { anchor: 'late-witness', collection: collectionId } }, actor),
      archive: (value: boolean) =>
        write({ operation: value ? 'library.archive' : 'library.unarchive', input: { collectionId } }, actor),
    };
  };
  const initial = await open();
  await initial.close();

  const registry = JSON.stringify([
    {
      id: collectionId,
      kind: 'research',
      name: 'late',
      displayName: 'Latest registration',
      root: external,
      sensitivity: 'internal',
      status: 'registered',
      updatedAt: '2026-12-10T00:00:00Z',
    },
  ]);
  writeFileSync(legacyRegistry, registry);
  const historical = new Database(legacyIndex, { nativeBinding: memorySqliteBinding() });
  historical.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  historical
    .prepare('INSERT INTO evidence_docs(anchor,kind,status,title,updated_at,collection_id) VALUES (?,?,?,?,?,?)')
    .run('late-witness', 'research', 'active', 'Late registered source', '2026-12-10T00:00:00Z', collectionId);
  historical.exec("INSERT INTO evidence_fts(evidence_fts) VALUES('rebuild')");
  historical.close();
  const oldBytes = readFileSync(legacyIndex);

  const stale = await open();
  assert.deepEqual(await stale.archive(true), { status: 404, error: 'Collection "research:late" not found' });
  await stale.close();

  const current = await open(true);
  const admitted = current.catalog.documentScope(actor.userId, true, collectionId);
  assert.equal(admitted?.manifest.status, 'registered');
  const privateIndex = join(installation, 'library', 'research-late', 'evidence.sqlite');
  assert.equal(admitted?.sqlitePath && relative(privateIndex, admitted.sqlitePath), '');
  const privateBytes = readFileSync(privateIndex);
  assert.deepEqual(
    (await current.search()).results.map(({ anchor }) => anchor),
    ['late-witness'],
  );
  assert.match(JSON.stringify(await current.graph()), /Late registered source/);

  const archived = await current.archive(true);
  assert.equal('manifest' in archived && archived.manifest.status, 'archived');
  assert.deepEqual((await current.search()).results, []);
  assert.deepEqual(await current.graph(), { nodes: [], edges: [], depth: 1 });
  await current.close();

  const restarted = await open(true);
  assert.equal(restarted.catalog.visible(actor.userId, true, collectionId)[0]?.manifest.status, 'archived');
  assert.deepEqual((await restarted.search()).results, []);
  const restored = await restarted.archive(false);
  assert.equal('manifest' in restored && restored.manifest.status, 'registered');
  assert.deepEqual(
    (await restarted.search()).results.map(({ anchor }) => anchor),
    ['late-witness'],
  );
  const afterRestore = await restarted.graph();
  assert.match(JSON.stringify(afterRestore), /Late registered source/);
  await restarted.close();

  assert.deepEqual(readFileSync(privateIndex), privateBytes);
  assert.deepEqual(readFileSync(legacyIndex), oldBytes);
  assert.equal(readFileSync(legacyRegistry, 'utf8'), registry);
});

test('new private registrations own their database and sensitivity narrows readers durably before reindex', async (t) => {
  const temporary = mkdtempSync(join(tmpdir(), 'library-private-register-'));
  const installation = join(temporary, 'installation');
  const external = join(temporary, 'external');
  const docsRoot = join(temporary, 'docs');
  const sessions: Array<() => Promise<void>> = [];
  t.after(async () => {
    for (const close of sessions) await close();
    rmSync(temporary, { recursive: true, force: true });
  });
  for (const path of [external, docsRoot]) mkdirSync(path, { recursive: true });
  const actor: PluginActionContext = {
    userId: 'fixture-owner',
    catId: 'user',
    invocationId: 'change',
    threadId: 'default',
    ownerAuthProvenance: 'strict',
    async assertCurrent() {},
  };
  const ports = {
    memoryDatabase: { canonicalPath: ':memory:', storageFormat: 1, installPrivateSqlite: true },
    memoryData: { dataDir: temporary, eventDbPath: ':memory:', projectIndex: { docsRoot, ownerUserId: actor.userId } },
  } as MemoryHostPorts;
  const open = async () => {
    const storage = await openMemoryStorage(ports, installation);
    sessions.push(() => storage.close());
    const catalog = createOwnedLibraryCatalog(storage, { projectDisplayName: 'Bound project' });
    assert.ok(catalog);
    return {
      catalog,
      close: () => storage.close(),
      write: createLibraryWrite(catalog, storage.runWrite),
      search: createOwnedEvidenceSearch({ db: storage.db, catalog }),
    };
  };
  const current = await open();
  const id = 'research:registered';
  const created = {
    operation: 'library.register',
    input: {
      id,
      kind: 'research',
      name: 'registered',
      displayName: 'New collection',
      root: external,
      sensitivity: 'public',
    },
  };
  assert.deepEqual(await current.write(created, { ...actor, ownerAuthProvenance: 'compatibility_fallback' }), {
    status: 403,
    error: 'Owner required',
  });
  const registered = await current.write(created, actor);
  assert.equal('manifest' in registered && relative(external, registered.manifest.root), '');
  assert.deepEqual(await current.write(created, actor), {
    status: 409,
    error: 'Collection "research:registered" already exists',
  });
  const nested = await current.write(
    {
      operation: 'library.register',
      input: { id: 'research:managed', kind: 'research', name: 'managed', displayName: 'Managed' },
    },
    actor,
  );
  assert.equal(
    'manifest' in nested &&
      relative(join(installation, 'library', 'sources', 'research-managed'), nested.manifest.root),
    '',
  );
  assert.deepEqual(
    await current.write(
      {
        ...created,
        input: { ...created.input, id: 'research:bad-root', root: installation },
      },
      actor,
    ),
    { status: 400, error: 'Root path must be an external directory outside the plugin installation' },
  );
  await assert.rejects(current.write({ ...created, input: { ...created.input, id: 'research:../bad-root' } }, actor));

  writeFileSync(join(external, 'narrow-witness.md'), '# narrow-witness');
  const rebuilt = await current.write({ operation: 'library.rebuild', input: { collectionId: id } }, actor);
  assert.equal('indexed' in rebuilt && rebuilt.indexed, 1);
  const query = {
    operation: 'search.evidence',
    input: {
      query: 'narrow-witness',
      options: { dimension: 'library', includeExpansion: false },
    },
  };
  assert.deepEqual(
    (await current.search(query, actor)).results.map(({ anchor }) => anchor),
    [id + ':doc/narrow-witness'],
  );
  const change = (sensitivity: string, confirm?: boolean) => ({
    operation: 'library.sensitivity',
    input: { collectionId: id, sensitivity, confirm },
  });
  assert.deepEqual(await current.write(change('private'), actor), {
    direction: 'narrowing',
    from: 'public',
    to: 'private',
    reindexTriggered: true,
  });
  assert.deepEqual((await current.search(query, actor)).results, []);
  assert.equal(current.catalog.visible(actor.userId, false, id).length, 0);
  const refused = await current.write(change('internal'), actor);
  assert.equal('status' in refused && refused.status, 409);
  assert.equal('requiresConfirmation' in refused && refused.requiresConfirmation, true);
  assert.deepEqual(await current.write(change('internal', true), actor), {
    direction: 'widening',
    from: 'private',
    to: 'internal',
  });
  assert.deepEqual(
    (await current.search(query, actor)).results.map(({ anchor }) => anchor),
    [id + ':doc/narrow-witness'],
  );

  await current.write(change('restricted'), actor);
  await current.close();
  const restarted = await open();
  assert.deepEqual((await restarted.search(query, actor)).results, []);
  assert.equal(restarted.catalog.visible(actor.userId, true, id)[0]?.manifest.sensitivity, 'restricted');
  const archive = await restarted.write(
    { operation: 'library.archive', input: { collectionId: 'research:managed' } },
    actor,
  );
  assert.equal('manifest' in archive && archive.manifest.status, 'archived');
  const restore = await restarted.write(
    { operation: 'library.unarchive', input: { collectionId: 'research:managed' } },
    actor,
  );
  assert.equal('manifest' in restore && restore.manifest.status, 'registered');
});

test('a completed late legacy rebuild publishes a new private generation without replacing the earlier copy', async (t) => {
  const temporary = mkdtempSync(join(tmpdir(), 'library-rebuilt-cutover-'));
  const installation = join(temporary, 'installation');
  const legacy = join(temporary, 'legacy');
  const docsRoot = join(legacy, 'docs');
  const external = join(legacy, 'source');
  const registry = join(legacy, 'library', 'collections.json');
  const index = join(dirname(registry), 'research-rebuilt', 'evidence.sqlite');
  const privateIndex = join(installation, 'library', 'research-rebuilt', 'evidence.sqlite');
  const receipt = join(installation, 'library', '.legacy-catalog-adopted');
  const sessions: Array<() => Promise<void>> = [];
  t.after(async () => {
    for (const close of sessions) await close();
    rmSync(temporary, { recursive: true, force: true });
  });
  for (const path of [external, docsRoot, dirname(index)]) mkdirSync(path, { recursive: true });
  const collectionId = 'research:rebuilt';
  const manifest = {
    id: collectionId,
    kind: 'research',
    displayName: 'Rebuilt',
    root: external,
    sensitivity: 'internal',
    status: 'active',
    updatedAt: '2026-12-08T00:00:00Z',
  };
  writeFileSync(registry, JSON.stringify([manifest]));
  const schema = readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8');
  const seed = (anchor: string, initialize: boolean) => {
    const db = new Database(index, { nativeBinding: memorySqliteBinding() });
    try {
      if (initialize) db.exec(schema);
      db.prepare(
        'INSERT INTO evidence_docs(anchor,kind,status,title,updated_at,collection_id) VALUES (?,?,?,?,?,?)',
      ).run(anchor, 'research', 'active', anchor, '2026-12-08T00:00:00Z', collectionId);
      db.exec("INSERT INTO evidence_fts(evidence_fts) VALUES ('rebuild')");
    } finally {
      db.close();
    }
  };
  seed('before-rebuild', true);
  const actor: PluginActionContext = {
    userId: 'owner',
    catId: 'user',
    invocationId: 'generation',
    threadId: 'default',
    ownerAuthProvenance: 'strict',
    async assertCurrent() {},
  };
  const ports = {
    memoryDatabase: { canonicalPath: ':memory:', storageFormat: 1, installPrivateSqlite: true },
    memoryData: { dataDir: legacy, eventDbPath: ':memory:', projectIndex: { docsRoot, ownerUserId: actor.userId } },
  } as MemoryHostPorts;
  const open = async () => {
    const storage = await openMemoryStorage(ports, installation);
    sessions.push(() => storage.close());
    const catalog = createOwnedLibraryCatalog(storage, { projectDisplayName: 'Project' });
    assert.ok(catalog);
    const evidence = createOwnedEvidenceSearch({ db: storage.db, catalog });
    return {
      catalog,
      close: () => storage.close(),
      write: createLibraryWrite(catalog, storage.runWrite),
      search: (query: string) =>
        evidence(
          {
            operation: 'search.evidence',
            input: {
              query,
              options: { dimension: 'collection', collections: [collectionId], includeExpansion: false },
            },
          },
          actor,
        ),
    };
  };
  const old = await open();
  assert.equal((await old.search('before-rebuild')).results[0]?.anchor, 'before-rebuild');
  await old.close();
  const original = readFileSync(privateIndex);
  seed('after-rebuild', false);
  const rebuiltRegistry = JSON.stringify([{ ...manifest, updatedAt: '2026-12-12T00:00:00Z' }]);
  const rebuiltIndex = readFileSync(index);
  const cutover = () =>
    installMemorySqlite(installation, ':memory:', ':memory:', ports.memoryData, { reconcileLibraryCatalog: true });
  writeFileSync(registry, '{invalid');
  await assert.rejects(cutover(), /catalog is invalid during cold cutover/);
  assert.throws(() => readFileSync(receipt), { code: 'ENOENT' });
  writeFileSync(registry, rebuiltRegistry);
  await cutover();
  const current = await open();
  const generation = current.catalog.documentScope(actor.userId, true, collectionId)?.sqlitePath;
  assert.match(generation ?? '', /evidence\.legacy-cutover\.[0-9a-f]{24}\.sqlite$/u);
  assert.equal((await current.search('after-rebuild')).results[0]?.anchor, 'after-rebuild');
  assert.deepEqual(readFileSync(privateIndex), original);
  await current.write({ operation: 'library.archive', input: { collectionId } }, actor);
  await current.close();
  const restarted = await open();
  assert.deepEqual((await restarted.search('after-rebuild')).results, []);
  const restored = await restarted.write({ operation: 'library.unarchive', input: { collectionId } }, actor);
  assert.equal('manifest' in restored && restored.manifest.status, 'registered');
  assert.equal(restarted.catalog.documentScope(actor.userId, true, collectionId)?.sqlitePath, generation);
  assert.equal((await restarted.search('after-rebuild')).results[0]?.anchor, 'after-rebuild');
  assert.deepEqual(readFileSync(index), rebuiltIndex);
  assert.equal(readFileSync(registry, 'utf8'), rebuiltRegistry);
});

test('private collection rebuild rejects secret documents, publishes clean siblings, and persists a blocked source', async (t) => {
  const temporary = mkdtempSync(join(tmpdir(), 'library-rebuild-'));
  const installation = join(temporary, 'installation');
  const docsRoot = join(temporary, 'docs');
  const source = join(temporary, 'bound');
  const sessions: Array<() => Promise<void>> = [];
  t.after(async () => {
    for (const close of sessions) await close();
    rmSync(temporary, { recursive: true, force: true });
  });
  for (const folder of [docsRoot, source]) mkdirSync(folder);
  const actor: PluginActionContext = {
    userId: 'fixture-owner',
    catId: 'user',
    threadId: 'default',
    invocationId: 'rebuild',
    ownerAuthProvenance: 'strict',
    async assertCurrent() {},
  };
  const ports = {
    memoryDatabase: { canonicalPath: ':memory:', storageFormat: 1, installPrivateSqlite: true },
    memoryData: { dataDir: temporary, eventDbPath: ':memory:', projectIndex: { docsRoot, ownerUserId: actor.userId } },
  } as MemoryHostPorts;
  let embeddings = 0;
  const open = async () => {
    const storage = await openMemoryStorage(ports, installation, { reconcileLibraryCatalog: true });
    sessions.push(() => storage.close());
    const catalog = createOwnedLibraryCatalog(storage, { projectDisplayName: 'Bound project' });
    assert.ok(catalog);
    return {
      catalog,
      close: () => storage.close(),
      write: createLibraryWrite(catalog, storage.runWrite),
      search: createOwnedEvidenceSearch({
        db: storage.db,
        catalog,
        embedding: {
          async embedQuery() {
            embeddings++;
            return null;
          },
        },
      }),
    };
  };
  const id = 'research:boxed';
  const state = await open();
  const created = await state.write(
    {
      operation: 'library.register',
      input: {
        id,
        kind: 'research',
        name: 'boxed',
        displayName: 'Boxed',
        root: source,
        scannerLevel: 1,
        sensitivity: 'public',
      },
    },
    actor,
  );
  assert.ok('manifest' in created);
  const cleanDoc = join(source, 'receipt.md');
  const safe = '# Boxed rebuild witness\n\nExplanation for the boxed rebuild.';
  const token = 'sk-' + 'Q'.repeat(37);
  const secret = '# Boxed rebuild witness\n\nTOKEN=' + token;
  writeFileSync(join(docsRoot, 'outside.md'), '# Boxed rebuild witness outside source');
  symlinkSync(docsRoot, join(source, 'outside'), process.platform === 'win32' ? 'junction' : 'dir');
  writeFileSync(cleanDoc, safe);
  writeFileSync(join(source, 'secret.md'), secret);
  const rebuild = { operation: 'library.rebuild', input: { collectionId: id } };
  const first = libraryWriteResponses['library.rebuild'].parse(await state.write(rebuild, actor));
  assert.ok('indexed' in first);
  assert.equal(first.indexed, 1);
  assert.equal(first.blocked, false);
  assert.deepEqual(first.rejectedAnchors, [id + ':doc/secret']);
  assert.equal(first.secretFindings[0]?.type, 'openai-key');
  assert.ok(!JSON.stringify(first).includes(token));
  const query = {
    operation: 'search.evidence',
    input: { query: 'boxed rebuild', options: { dimension: 'collection', collections: [id] } },
  };
  assert.deepEqual(
    (await state.search(query, actor)).results.map(({ anchor }) => anchor),
    [id + ':doc/receipt'],
  );
  const unchanged = await state.write(rebuild, actor);
  assert.equal('skipped' in unchanged && unchanged.skipped, 1);
  const sqlitePath = state.catalog.documentScope(actor.userId, true, id)?.sqlitePath;
  assert.ok(sqlitePath);
  const setup = new Database(sqlitePath, { nativeBinding: memorySqliteBinding(), fileMustExist: true });
  try {
    setup.exec('CREATE TABLE evidence_vectors(anchor TEXT PRIMARY KEY, embedding BLOB)');
    setup.prepare('INSERT INTO evidence_vectors VALUES (?,?)').run(id + ':doc/receipt', Buffer.from([0]));
    setup
      .prepare('INSERT INTO evidence_passages(doc_anchor,passage_id,content,created_at) VALUES (?,?,?,?)')
      .run(id + ':doc/receipt', 'fixture-passage', safe, '2026-12-10T00:00:00Z');
  } finally {
    setup.close();
  }
  writeFileSync(cleanDoc, secret);
  await assert.rejects(
    state.write(rebuild, {
      ...actor,
      async assertCurrent() {
        throw new Error('withdrawn');
      },
    }),
    /withdrawn/,
  );
  assert.equal(state.catalog.visible(actor.userId, true, id)[0]?.manifest.status, 'active');
  const blocked = await state.write(rebuild, actor);
  assert.equal('blocked' in blocked && blocked.blocked, true);
  assert.equal(state.catalog.visible(actor.userId, true, id)[0]?.manifest.status, 'blocked');
  assert.deepEqual((await state.search(query, actor)).results, []);
  await state.close();
  const retired = new Database(sqlitePath, {
    readonly: true,
    nativeBinding: memorySqliteBinding(),
    fileMustExist: true,
  });
  try {
    assert.equal(retired.prepare('SELECT COUNT(*) FROM evidence_vectors').pluck().get(), 0);
    assert.equal(retired.prepare('SELECT COUNT(*) FROM evidence_passages').pluck().get(), 0);
    assert.equal(retired.prepare('SELECT COUNT(*) FROM evidence_docs').pluck().get(), 0);
  } finally {
    retired.close();
  }
  const reopened = await open();
  assert.equal(reopened.catalog.visible(actor.userId, true, id)[0]?.manifest.status, 'blocked');
  assert.deepEqual((await reopened.search(query, actor)).results, []);
  assert.equal(readFileSync(cleanDoc, 'utf8'), secret);
  writeFileSync(cleanDoc, safe);
  const restored = await reopened.write(rebuild, actor);
  assert.equal(reopened.catalog.visible(actor.userId, true, id)[0]?.manifest.status, 'stale');
  embeddings = 0;
  assert.equal('indexed' in restored && restored.indexed, 1);
  assert.deepEqual(
    (await reopened.search(query, actor)).results.map(({ anchor }) => anchor),
    [id + ':doc/receipt'],
  );
  assert.equal(embeddings, 0);
});
