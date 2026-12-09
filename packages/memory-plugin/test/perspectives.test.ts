import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import { dispatchPerspective } from '../src/operations/perspective.js';
import { SearchOperations } from '../src/operations/search.js';

test('F209-style project plan runs raw recall and returns typed anchor readers without mutating evidence', async (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'perspective-'));
  const docsRoot = join(repo, 'docs');
  const planPath = join(docsRoot, 'perspectives', 'F209', 'orientation.md');
  mkdirSync(dirname(planPath), { recursive: true });
  writeFileSync(planPath, `
---
schemaVersion: 1
id: F209/orientation
title: F209 Orientation
featureIds: [F209]
ownerCatId: codex
intent: Orient a new member on F209.
steps:
  - id: recall
    type: search_evidence
    query: F209 Phase D
    scope: docs
    mode: hybrid
    depth: raw
    limit: 5
    dimension: project
  - id: open
    type: open_anchor
    source: previous_step
    selector: top
    maxOpen: 3
outputPolicy:
  storesResults: false
  returnsConclusion: false
  requiresAnchors: true
---
Orientation plan.
`.trimStart(), 'utf8');
  const originalPlan = readFileSync(planPath, 'utf8');
  const invalidPlan = join(dirname(planPath), 'invalid.md');
  writeFileSync(invalidPlan, originalPlan.replace('schemaVersion: 1', 'schemaVersion: 2'), 'utf8');
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE evidence_docs (
      anchor TEXT PRIMARY KEY, kind TEXT, status TEXT, title TEXT, summary TEXT, keywords TEXT, provenance_tier TEXT,
      source_path TEXT, source_hash TEXT, updated_at TEXT, authority TEXT, superseded_by TEXT, activation TEXT,
      drill_down_json TEXT, world_id TEXT, collection_id TEXT
    );
    CREATE TABLE evidence_passages(doc_anchor TEXT, passage_id TEXT, content TEXT, speaker TEXT, position INTEGER, created_at TEXT);
    CREATE VIRTUAL TABLE passage_fts USING fts5(content, content=evidence_passages, content_rowid=rowid);
    INSERT INTO evidence_docs(anchor,kind,status,title,summary,source_path,updated_at,authority)
      VALUES ('F209','feature','active','F209 Phase D','F209 Phase D','features/F209.md','2026-12-08','validated');
    INSERT INTO evidence_passages VALUES ('F209','md-0','F209 Phase D contract',NULL,0,'2026-12-08');
    INSERT INTO passage_fts(rowid,content) VALUES (1,'F209 Phase D contract');
  `);
  t.after(() => {
    db.close();
    rmSync(planPath);
    rmSync(invalidPlan);
    rmdirSync(dirname(planPath));
    rmdirSync(join(docsRoot, 'perspectives'));
    rmdirSync(docsRoot);
    rmdirSync(repo);
  });
  let userId = 'unrelated';
  const source = {
    async caller() { return { userId, viewer: { type: 'cat' as const, catId: 'codex' }, threadId: 'thread', invocationId: 'run' }; },
    async assertCurrent() {},
  };
  const search = new SearchOperations(db, undefined, source.assertCurrent);
  const call = (input: unknown) => dispatchPerspective(db, source, search, { docsRoot, ownerUserId: 'owner' },
    { operation: 'perspectives.run', input });
  assert.deepEqual(await call({ featureId: 'F209', slug: 'orientation' }), { status: 403, error: 'The configured owner is required' });
  userId = 'owner';
  const output = await call({ featureId: 'F209', slug: 'orientation', actorCatId: 'forged' });
  assert.ok('steps' in output);
  assert.equal(output.actorCatId, 'codex');
  assert.deepEqual(output.steps.map(({ id, status }) => ({ id, status })), [
    { id: 'recall', status: 'ok' }, { id: 'open', status: 'ok' },
  ]);
  assert.equal(output.steps[0]?.effectiveMode, 'lexical');
  assert.deepEqual(output.openedAnchors.map(({ anchor, readRef, status }) => ({ anchor, readRef, status })), [{
    anchor: 'F209',
    status: 'route_identified',
    readRef: { kind: 'file', path: 'docs/features/F209.md', startLine: 1, endLine: 120 },
  }]);
  const escaped = await call({ featureId: '..', slug: '../bad-plan' });
  assert.ok('status' in escaped && escaped.status === 400);
  assert.deepEqual(await call({ featureId: 'F209', slug: 'missing' }), {
    status: 404, error: 'Perspective plan not found: F209/missing',
  });
  const invalid = await call({ featureId: 'F209', slug: 'invalid' });
  assert.ok('status' in invalid && invalid.status === 400);
  assert.match(invalid.error, /schemaVersion/);
  assert.equal(readFileSync(planPath, 'utf8'), originalPlan);
  assert.equal('conclusion' in output, false);
  assert.equal('storedResults' in output, false);
  assert.equal(db.prepare('SELECT COUNT(*) FROM evidence_docs').pluck().get(), 1);
});
