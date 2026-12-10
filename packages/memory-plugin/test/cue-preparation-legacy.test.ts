import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  type VectorGenerationId,
  vectorGenerationTables,
} from '@clowder-ai/plugin-memory-contract/vector-source-invalidation';
import Database from 'better-sqlite3';
import { ContextProjectCueSource } from '../src/cue/sources/ContextProjectCueSource.js';

const sha = (input: string) => createHash('sha256').update(input).digest('hex');

test('an old home preparation coordinate reads the pinned catalog and active index revision without embedding again', async (t) => {
  const fixture = await mkdtemp(join(tmpdir(), 'prepared-home-legacy-'));
  const project = await realpath(fixture);
  const root = await mkdir(join(project, 'docs'), { recursive: true }).then(() => realpath(join(project, 'docs')));
  await mkdir(join(project, 'library'));
  const collectionId = 'project:cat-cafe';
  const anchor = 'F123';
  const sourcePath = 'fixture.md';
  const content = '# Canonical fixture\nOne bounded project document.\nMore.';
  const manifest = {
    id: collectionId,
    kind: 'project',
    root,
    ownerUserId: 'owner',
    sensitivity: 'private',
    status: 'active',
    updatedAt: '2026-11-01T09:30:00.000Z',
  };
  const manifestPath = join(project, 'library', 'collections.json');
  await writeFile(manifestPath, JSON.stringify([manifest]));
  await writeFile(join(root, sourcePath), content);
  const sourceHash = sha(content);
  const binding = sha(
    JSON.stringify([
      collectionId,
      project,
      root,
      manifest.ownerUserId,
      manifest.sensitivity,
      manifest.status,
      manifest.updatedAt,
    ]),
  );
  const oldAnchor =
    'project-collection:' + Buffer.from(JSON.stringify({ collectionId, anchor, binding })).toString('base64url');
  const expectedRevision = 'sha256:' + sha([sourcePath, content].join('\0'));
  const request = {
    scope: { ownerUserId: 'owner', threadId: 'thread', invocationId: 'turn' },
    anchor: oldAnchor,
    expectedRevision,
    window: { offset: 3 },
  };
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE evidence_docs (
      anchor TEXT PRIMARY KEY, status TEXT, kind TEXT, superseded_by TEXT, source_path TEXT, source_hash TEXT
    );
  `);
  db.prepare("INSERT INTO evidence_docs VALUES (?, 'active', 'feature', NULL, ?, ?)").run(
    anchor,
    sourcePath,
    sourceHash,
  );
  const g0 = vectorGenerationTables('g0').documentSources;
  const g1 = vectorGenerationTables('g1').documentSources;
  for (const table of [g0, g1]) db.exec(`CREATE TABLE ${table} (anchor TEXT PRIMARY KEY, source_hash TEXT)`);
  db.prepare(`INSERT INTO ${g0} VALUES (?, 'stale-vector')`).run(anchor);
  db.prepare(`INSERT INTO ${g1} VALUES (?, ?)`).run(anchor, sourceHash);

  let selected: VectorGenerationId | null = 'g1';
  let indexAdmissions = 0;
  const cue = new ContextProjectCueSource({
    db,
    dataDir: project,
    homeProjectPath: project,
    homeDocsRoot: root,
    async currentProjectPath() {
      return project;
    },
    async assertCurrent() {},
    embedding: {
      async embedQuery() {
        assert.fail('Drilling a prepared source cannot request a new embedding');
      },
    },
    async readGeneration(id) {
      assert.equal(id, collectionId);
      indexAdmissions++;
      return selected;
    },
  });
  const current = await cue.read(request);
  assert.equal(current.status, 'ok');
  if (current.status !== 'ok') assert.fail('Legacy sealed coordinate should remain readable');
  assert.equal(current.payload.collectionId, collectionId);
  assert.equal(current.payload.sourceRevision, expectedRevision);
  assert.equal(current.payload.content, content.slice(3));
  selected = 'g0';
  assert.deepEqual(await cue.read(request), { status: 'not_available', invalidationReason: 'source_corrected' });
  db.prepare(`UPDATE ${g0} SET source_hash = ? WHERE anchor = ?`).run(sourceHash, anchor);
  assert.equal((await cue.read(request)).status, 'ok');
  selected = null;
  assert.deepEqual(await cue.read(request), { status: 'not_available', invalidationReason: 'scope_revoked' });
  await writeFile(manifestPath, JSON.stringify([{ ...manifest, ownerUserId: 'other-owner' }]));
  assert.deepEqual(await cue.read(request), { status: 'not_available', invalidationReason: 'scope_revoked' });
  assert.equal(indexAdmissions, 4, 'the revoked collection cannot admit an index read');
});
