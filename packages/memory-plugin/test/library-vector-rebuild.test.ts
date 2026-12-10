import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { initializeShadowVectorGeneration } from '@clowder-ai/plugin-memory-contract/vector-generation-maintenance';
import type { PluginActionContext } from '@clowder-ai/plugin-sdk';
import Database from 'better-sqlite3';
import { ProjectDocumentIndex } from '../dist/indexer/ProjectDocumentIndex.js';
import { createOwnedLibraryCatalog } from '../dist/library/owned-library-catalog.js';
import { createLibraryVectorBackfill, libraryVectorSchedule } from '../dist/library/owned-library-vector-rebuild.js';
import { loadMemoryVectorExtension, memorySqliteBinding, openMemoryStorage } from '../dist/open-memory-storage.js';
import { createLibraryWrite } from '../dist/operations/library-write.js';
import { createOwnedThreadIndexRefresh } from '../dist/operations/owned-thread-index-refresh.js';
import { SearchOperations } from '../dist/operations/search.js';
import type { MemoryHostPorts } from '../src/host-port.js';

test(
  'external rebuild resumes its private vector job across activation and publishes a complete native generation',
  { timeout: 8000 },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'library-vector-rebuild-'));
    const external = join(root, 'external');
    const docsRoot = join(root, 'docs');
    const installation = join(root, 'private');
    const closes: Array<() => Promise<void>> = [];
    t.after(async () => {
      for (const close of closes) await close();
      rmSync(root, { recursive: true, force: true });
    });
    mkdirSync(external);
    mkdirSync(docsRoot);
    writeFileSync(join(external, 'clean.md'), '# Bound clean document\n\nViolet daylight');
    writeFileSync(join(external, 'secret.md'), '# Would leak\n\nTOKEN=sk-' + 'Q'.repeat(37));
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
      memoryData: { dataDir: root, eventDbPath: ':memory:', projectIndex: { docsRoot, ownerUserId: actor.userId } },
    } as MemoryHostPorts;
    const open = async () => {
      const storage = await openMemoryStorage(ports, installation);
      closes.push(() => storage.close());
      const catalog = createOwnedLibraryCatalog(storage, { projectDisplayName: 'Fixture project' });
      assert.ok(catalog);
      return { storage, catalog };
    };
    const collectionId = 'research:vector';
    const first = await open();
    let triggered = 0;
    const write = createLibraryWrite(first.catalog, first.storage.runWrite, undefined, {
      async triggerOwn(input) {
        assert.deepEqual(input, { contributionId: libraryVectorSchedule });
        await first.storage.runWrite(() => {
          triggered++;
        });
      },
    });
    const registration = await write(
      {
        operation: 'library.register',
        input: {
          id: collectionId,
          kind: 'research',
          name: 'vector',
          displayName: 'Vector',
          root: external,
          scannerLevel: 0,
          sensitivity: 'public',
        },
      },
      actor,
    );
    assert.ok('manifest' in registration);
    const lexical = await write({ operation: 'library.rebuild', input: { collectionId } }, actor);
    assert.equal('indexed' in lexical && lexical.indexed, 1);
    assert.equal(triggered, 1);
    assert.equal(first.catalog.visible(actor.userId, true, collectionId)[0]?.manifest.status, 'stale');
    const privateIndex = first.catalog.documentScope(actor.userId, true, collectionId)?.sqlitePath;
    assert.ok(privateIndex);
    const legacy = new Database(privateIndex, { nativeBinding: memorySqliteBinding(), fileMustExist: true });
    try {
      assert.equal(loadMemoryVectorExtension(legacy), true);
      initializeShadowVectorGeneration(legacy, { modelId: 'old-g0', modelRev: '0', dim: 2 });
      legacy
        .prepare('INSERT INTO evidence_passages(doc_anchor,passage_id,content,created_at) VALUES (?,?,?,?)')
        .run(collectionId + ':doc/clean', 'old-paragraph', 'Bound clean document fragment', '2026-12-10T00:00:00Z');
    } finally {
      legacy.close();
    }
    await first.storage.close();

    const reopened = await open();
    const model = {
      modelId: 'fixture-vec',
      modelRev: '1',
      dim: 2,
      generationId: 'g1',
      representationFingerprint: 'fixture-recipe',
    };
    const cancelDuringEncode = new AbortController();
    const seen: string[] = [];
    const backfill = createLibraryVectorBackfill(reopened.storage, reopened.catalog, {
      async encode({ text }) {
        seen.push(text);
        cancelDuringEncode.abort();
        return { bindingId: 'live-bind', model, vector: [1, 0] };
      },
      async isCurrent({ bindingId }) {
        return bindingId === 'live-bind';
      },
    });
    const occurrence = (signal: AbortSignal) => ({
      schedule: { contributionId: libraryVectorSchedule, occurrenceId: 'fixture-occurrence', timeZone: 'UTC' },
      signal,
    });
    await assert.rejects(backfill({}), /requires its declared schedule/);
    await assert.rejects(backfill({}, occurrence(cancelDuringEncode.signal)), { name: 'AbortError' });
    assert.equal(reopened.catalog.visible(actor.userId, true, collectionId)[0]?.manifest.status, 'stale');
    const ready = createLibraryVectorBackfill(reopened.storage, reopened.catalog, {
      async encode({ text }) {
        seen.push(text);
        return { bindingId: 'live-bind', model, vector: [1, 0] };
      },
      async isCurrent({ bindingId }) {
        return bindingId === 'live-bind';
      },
    });
    assert.deepEqual(await ready({}, occurrence(new AbortController().signal)), { completed: 1 });
    assert.deepEqual(await ready({}, occurrence(new AbortController().signal)), { completed: 0 });
    assert.ok(seen.every((text) => text.includes('Bound clean document') && !text.includes('Would leak')));
    assert.equal(reopened.catalog.visible(actor.userId, true, collectionId)[0]?.manifest.status, 'active');

    const rebuild = createLibraryWrite(reopened.catalog, reopened.storage.runWrite, undefined, {
      async triggerOwn() {},
    });
    await rebuild({ operation: 'library.rebuild', input: { collectionId } }, actor);
    const g0 = createLibraryVectorBackfill(reopened.storage, reopened.catalog, {
      async encode() {
        return { bindingId: 'g0-bind', model: { modelId: 'replacement-g0', modelRev: '2', dim: 3 }, vector: [1, 0, 0] };
      },
      async isCurrent() {
        return true;
      },
    });
    assert.deepEqual(await g0({}, occurrence(new AbortController().signal)), { completed: 1 });
    assert.ok(privateIndex);
    const db = new Database(privateIndex, {
      readonly: true,
      fileMustExist: true,
      nativeBinding: memorySqliteBinding(),
    });
    try {
      assert.equal(loadMemoryVectorExtension(db), true);
      assert.equal(db.prepare("SELECT state FROM vector_generations WHERE id='g1'").pluck().get(), 'ready');
      assert.equal(db.prepare('SELECT COUNT(*) FROM document_vector_sources_g1').pluck().get(), 1);
      assert.equal(db.prepare('SELECT COUNT(*) FROM passage_vector_sources_g1').pluck().get(), 1);
      assert.equal(
        db.prepare("SELECT value FROM embedding_meta WHERE key='embedding_model_id'").pluck().get(),
        'replacement-g0',
      );
      assert.equal(db.prepare('SELECT COUNT(*) FROM passage_vector_sources').pluck().get(), 1);
      const query = new SearchOperations(
        db,
        {
          async embedQuery() {
            return { model: { ...model, generationId: 'g1' }, vector: [1, 0] };
          },
        },
        async () => {},
      );
      const result = await query.query({ query: 'unrelated keywords', options: { mode: 'semantic', scope: 'all' } });
      assert.deepEqual(
        result.hits.map(({ anchor }) => anchor),
        [collectionId + ':doc/clean'],
      );
    } finally {
      db.close();
    }
  },
);

test(
  'project rebuild counts documents and owned threads and queues their private native vectors',
  { timeout: 8000 },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'library-project-rebuild-'));
    const docsRoot = join(root, 'docs');
    const installation = join(root, 'private');
    mkdirSync(docsRoot);
    writeFileSync(join(docsRoot, 'project-doc.md'), '# Project guide\n\nPlugin-owned project witness.');
    const actor: PluginActionContext = {
      userId: 'fixture-owner',
      catId: 'user',
      threadId: 'owner-thread',
      invocationId: 'rebuild-project',
      ownerAuthProvenance: 'strict',
      async assertCurrent() {},
    };
    const config = { docsRoot, ownerUserId: actor.userId };
    const storage = await openMemoryStorage(
      {
        memoryDatabase: { canonicalPath: ':memory:', storageFormat: 1, installPrivateSqlite: true },
        memoryData: { dataDir: root, eventDbPath: ':memory:', projectIndex: config },
      } as MemoryHostPorts,
      installation,
    );
    const documents = new ProjectDocumentIndex(storage, config);
    t.after(async () => {
      await documents.close();
      await storage.close();
      rmSync(root, { recursive: true, force: true });
    });
    const catalog = createOwnedLibraryCatalog(storage, { projectDisplayName: 'Fixture project' });
    assert.ok(catalog);
    const thread = { id: 'owner-thread', title: 'Private thread witness', participants: ['coo'], lastActiveAt: 120 };
    const threads = createOwnedThreadIndexRefresh(storage, {
      async list() {
        return [thread];
      },
      async has(id) {
        return id === thread.id;
      },
      async messages() {
        return [{ id: 'turn', content: 'Owned private indexed turn', timestamp: 110 }];
      },
    });
    const encoder = {
      async encode({ text }: { text: string }) {
        assert.ok(text.trim());
        return { bindingId: 'project', model: { modelId: 'project-model', modelRev: '1', dim: 2 }, vector: [1, 0] };
      },
      async isCurrent() {
        return true;
      },
    };
    const backfill = createLibraryVectorBackfill(storage, catalog, encoder);
    let scheduled = false;
    const rebuild = createLibraryWrite(
      catalog,
      storage.runWrite,
      async (id, force, current) => {
        assert.equal(id, 'project:cat-cafe');
        const d = await documents.rebuild(force, current);
        const h = await threads({ force, assertCurrent: current });
        return { docsIndexed: d.docsIndexed + h.docsIndexed, docsSkipped: d.docsSkipped + h.docsSkipped };
      },
      {
        async triggerOwn(input) {
          assert.deepEqual(input, { contributionId: libraryVectorSchedule });
          await storage.runWrite(() => {
            scheduled = true;
          });
        },
      },
    );
    const first = await rebuild({ operation: 'library.rebuild', input: { collectionId: 'project:cat-cafe' } }, actor);
    assert.deepEqual(first, { indexed: 2, skipped: 0, blocked: false, secretFindings: [] });
    assert.equal(scheduled, true);
    assert.equal(
      storage.db.prepare("SELECT title FROM evidence_docs WHERE anchor='thread-owner-thread'").pluck().get(),
      thread.title,
    );
    assert.deepEqual(
      await backfill(
        {},
        {
          schedule: { contributionId: libraryVectorSchedule, occurrenceId: 'project-occurrence', timeZone: 'UTC' },
          signal: new AbortController().signal,
        },
      ),
      { completed: 1 },
    );
    assert.equal(storage.db.prepare('SELECT COUNT(*) FROM document_vector_sources').pluck().get(), 2);
    assert.ok(
      storage.db
        .prepare('SELECT 1 FROM passage_vector_sources WHERE passage_key=?')
        .get(JSON.stringify(['thread-owner-thread', 'msg-turn'])),
    );
    assert.equal(
      storage.db
        .prepare("SELECT COUNT(*) FROM embedding_meta WHERE key='library_project_vector_rebuild_revision'")
        .pluck()
        .get(),
      0,
    );
  },
);
