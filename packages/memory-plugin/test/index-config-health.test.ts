import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { memoryIndexStatusResult } from '@clowder-ai/plugin-memory-contract/maintenance';
import type { PluginActionContext } from '@clowder-ai/plugin-sdk';
import Database from 'better-sqlite3';
import { createOwnedLibraryCatalog } from '../src/library/owned-library-catalog.js';
import { dispatchIndexStatus } from '../src/operations/index-status.js';

test('index status retains legacy counts and derives private Library warnings with the original detector order', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'index-config-health-'));
  const library = join(root, 'library');
  const empty = join(root, 'empty');
  const notDirectory = join(root, 'file.md');
  mkdirSync(library);
  mkdirSync(empty);
  writeFileSync(notDirectory, 'fixture');
  const owner = 'fixture-owner';
  const docsRoot = join(root, 'missing-docs');
  const db = new Database(':memory:');
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  db.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  db.exec("INSERT INTO evidence_docs (anchor, kind, status, title, updated_at) VALUES ('x', 'thread', 'active', 'Fixture', '2026-12-04')");
  const manifest = (id: string, source: string, status = 'active', sensitivity = 'internal', ownerUserId?: string) => ({
    id: 'research:' + id, kind: 'research', name: id, displayName: id, root: source, status, sensitivity, ownerUserId,
  });
  writeFileSync(join(library, 'collections.json'), JSON.stringify([
    manifest('empty', empty, 'registered'),
    manifest('file', notDirectory, 'blocked'),
    manifest('retired', join(root, 'not-there-anymore'), 'archived'),
    manifest('private', join(root, 'missing-private'), 'active', 'private', owner),
    manifest('foreign', join(root, 'missing-foreign'), 'active', 'private', 'foreign'),
  ]));
  const catalog = createOwnedLibraryCatalog({ db, data: {
    dataDir: root, eventDbPath: ':memory:', projectIndex: { docsRoot, ownerUserId: owner },
  } }, { projectDisplayName: 'Fixture' });
  assert.ok(catalog);
  const caller: PluginActionContext = {
    catId: 'user', userId: owner, threadId: 'default', invocationId: 'index-status',
    ownerAuthProvenance: 'strict', async assertCurrent() {},
  };
  const base = { operation: 'index.status', input: { generationId: 'g0' } };
  const status = memoryIndexStatusResult.parse(await dispatchIndexStatus(db, base, catalog, caller));
  assert.equal(status.docs_count, 1);
  assert.equal(status.threads_count, 1);
  assert.equal(status.last_document_updated_at, '2026-12-04');
  assert.equal(status.configHealth, undefined);
  const request = { ...base, input: { generationId: 'g0', passageEmbeddingReady: false } };
  const publicHealth = memoryIndexStatusResult.parse(await dispatchIndexStatus(db, request, catalog)).configHealth!;
  assert.equal(publicHealth.functionalStatus, 'degraded');
  assert.deepEqual(publicHealth.configWarnings.map(({ code }) => code), [
    'docs_root_suspicious', 'embedding_disabled', 'vectors_empty', 'graph_empty', 'vec_table_missing',
  ]);
  assert.equal(publicHealth.configWarnings[0]?.message,
    'Collection root paths look broken: project:cat-cafe (missing), research:empty (empty), research:file (not_directory).');
  const ownerHealth = memoryIndexStatusResult.parse(await dispatchIndexStatus(db, request, catalog, caller)).configHealth!;
  assert.match(ownerHealth.configWarnings[0]!.message, /research:private \(missing\)/);
  assert.doesNotMatch(ownerHealth.configWarnings[0]!.message, /research:(retired|foreign)/);
  const foreignHealth = memoryIndexStatusResult.parse(await dispatchIndexStatus(
    db, request, catalog, { ...caller, userId: 'foreign' },
  )).configHealth;
  assert.deepEqual(foreignHealth, publicHealth);

  db.exec("INSERT INTO embedding_meta VALUES ('embedding_model_id', 'fixture')");
  db.exec("INSERT INTO edges (from_anchor, to_anchor, relation) VALUES ('x', 'x', 'related')");
  db.exec('CREATE TABLE evidence_vectors (id INTEGER PRIMARY KEY); INSERT INTO evidence_vectors VALUES (1)');
  db.exec('CREATE TABLE passage_vectors (id INTEGER PRIMARY KEY); INSERT INTO passage_vectors VALUES (1)');
  const available = { ...base, input: { generationId: 'g0', passageEmbeddingReady: true } };
  assert.deepEqual((await dispatchIndexStatus(db, available)).configHealth, {
    functionalStatus: 'ok', passageVectorsSupported: true, configWarnings: [],
  });
  db.exec("INSERT INTO embedding_meta VALUES ('vector_invalidation_quarantined', '1')");
  const quarantined = (await dispatchIndexStatus(db, available)).configHealth!;
  assert.equal(quarantined.functionalStatus, 'degraded');
  assert.equal(quarantined.passageVectorsSupported, false);
  assert.deepEqual(quarantined.configWarnings.map(({ code }) => code), ['vec_table_missing']);
});


test('index status uses the ready private generation and reports a retained G0 during the G1 build', async (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  db.exec([
    "INSERT INTO embedding_meta VALUES ('embedding_model_id','legacy'), ('embedding_model_rev','r0'), ('embedding_dim','2')",
    "CREATE TABLE embedding_meta_g1 (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
    "INSERT INTO embedding_meta_g1 VALUES ('embedding_model_id','modern'), ('embedding_model_rev','r1'), " +
      "('embedding_dim','2'), ('embedding_representation_fingerprint','recipe-g1')",
    "INSERT INTO vector_generations(id,fingerprint,state) VALUES('g1','recipe-g1','building')",
    'CREATE TABLE evidence_vectors (id INTEGER PRIMARY KEY)',
    'INSERT INTO evidence_vectors VALUES (1)',
    'CREATE TABLE passage_vectors (id INTEGER PRIMARY KEY)',
    'INSERT INTO passage_vectors VALUES (1)',
    'CREATE TABLE evidence_vectors_g1 (id INTEGER PRIMARY KEY)',
    'INSERT INTO evidence_vectors_g1 VALUES (1), (2)',
    'CREATE TABLE passage_vectors_g1 (id INTEGER PRIMARY KEY)',
    'INSERT INTO passage_vectors_g1 VALUES (1), (2)',
  ].join(';'));
  const legacy = { modelId: 'legacy', modelRev: 'r0', dim: 2, generationId: 'g0' };
  const modern = {
    modelId: 'modern', modelRev: 'r1', dim: 2, generationId: 'g1', representationFingerprint: 'recipe-g1',
  };
  const read = async (active = modern, retained = legacy) => memoryIndexStatusResult.parse(
    await dispatchIndexStatus(db, {
      operation: 'index.status',
      input: { generationId: 'g0', generationSelection: { desired: 'g1', active, retained } },
    }),
  );

  const building = await read();
  assert.deepEqual(building.embedding_generation, { desired: 'g1', effective: 'g0', building: true });
  assert.equal(building.embedding_model, 'legacy');
  assert.equal(building.passage_vectors_count, 1);
  assert.equal(building.configHealth?.passageVectorsSupported, true);

  db.exec("UPDATE vector_generations SET state='ready' WHERE id='g1'");
  const ready = await read();
  assert.deepEqual(ready.embedding_generation, { desired: 'g1', effective: 'g1', building: false });
  assert.equal(ready.embedding_model, 'modern');
  assert.equal(ready.passage_vectors_count, 2);
  assert.equal((await read({ ...modern, representationFingerprint: 'wrong-recipe' })).embedding_generation?.effective, 'g0');

  db.exec("INSERT INTO embedding_meta_g1 VALUES ('vector_invalidation_quarantined','1')");
  assert.equal((await read()).embedding_generation?.effective, 'g0');
  const unavailable = await read(modern, { ...legacy, modelRev: 'other' });
  assert.deepEqual(unavailable.embedding_generation, { desired: 'g1', building: false });
  assert.equal(unavailable.configHealth?.passageVectorsSupported, false);
});
