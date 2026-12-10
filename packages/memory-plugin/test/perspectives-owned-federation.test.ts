import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { dispatchPerspective } from '../dist/operations/perspective.js';
import { SearchOperations } from '../dist/operations/search.js';
import { createOwnedLibraryCatalog } from '../dist/library/owned-library-catalog.js';
import { createOwnedPerspectiveFederation } from '../dist/perspectives/owned-perspective-federation.js';

const schema = readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8');
const owner = 'perspective-owner';

test('an installed Perspective reads its library, retains scoped graph rank and reopens collection sources', async (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'perspective-owned-'));
  const docsRoot = join(repo, 'docs');
  const dataDir = join(repo, 'data');
  const plan = join(docsRoot, 'perspectives', 'F209', 'federate.md');
  mkdirSync(dirname(plan), { recursive: true });
  writeFileSync(plan, `
---
schemaVersion: 1
id: F209/federate
title: Perspective federation
featureIds: [F209]
ownerCatId: codex
intent: Resolve a collection document and graph anchor.
steps:
  - id: recall
    type: search_evidence
    query: sentinel
    scope: docs
    mode: lexical
    dimension: collection
    collections: ['world:public', 'world:private']
  - id: open-search
    type: open_anchor
    source: previous_step
    selector: top
    maxOpen: 2
  - id: graph
    type: graph_resolve
    anchor: public-reference
  - id: open-graph
    type: open_anchor
    source: previous_step
    selector: top
    maxOpen: 1
outputPolicy:
  storesResults: false
  returnsConclusion: false
  requiresAnchors: true
---
Fixture.
`.trimStart());
  const roots = [
    { id: 'world:public', sensitivity: 'public', name: 'public' },
    { id: 'world:private', sensitivity: 'private', name: 'private' },
  ] as const;
  for (const entry of roots) {
    const folder = join(dataDir, 'library', entry.id.replace(':', '-'));
    mkdirSync(folder, { recursive: true });
    const database = new Database(join(folder, 'evidence.sqlite'));
    try {
      database.exec(schema);
      database.prepare(`
        INSERT INTO evidence_docs(anchor,kind,status,title,summary,source_path,collection_id,updated_at)
        VALUES (?,'research','active',?,'sentinel source','Reports/Reference One.md',?,'2026-12-09')
      `).run(entry.name + '-reference', entry.name + ' sentinel', entry.id);
      database.prepare(`
        INSERT INTO evidence_docs(anchor,kind,status,title,summary,source_path,collection_id,updated_at)
        VALUES (?,'research','active',?,'graph ranking case','Reports/Reference Two.md',?,'2026-12-09')
      `).run(entry.name + '-2', entry.name + ' sentinel peer', entry.id);
      database.prepare(`
        INSERT INTO edges (from_anchor,to_anchor,relation,to_collection_id,edge_sensitivity)
        VALUES ('public-reference','private-reference','related_to','world:private','private'),
          ('public-2','public-reference','related_to','world:public','public'),
          ('public-2','other-public-document','related_to','world:public','public')
      `).run();
      database.exec("INSERT INTO evidence_fts(evidence_fts) VALUES('rebuild')");
    } finally {
      database.close();
    }
  }
  const registry = join(dataDir, 'library', 'collections.json');
  const manifests = roots.map((entry) => ({
    ...entry, kind: 'world', displayName: entry.name, root: join(repo, entry.name),
    createdAt: '2026-12-09T00:00:00.000Z', updatedAt: '2026-12-09T00:00:00.000Z',
    ownerUserId: owner, indexPolicy: { autoRebuild: false },
    reviewPolicy: { authorityCeiling: 'validated', requireOwnerApproval: false },
  }));
  writeFileSync(registry, JSON.stringify(manifests));
  const db = new Database(':memory:');
  db.exec(schema);
  t.after(() => {
    db.close();
    rmSync(repo, { recursive: true, force: true });
  });
  const projectIndex = { docsRoot, ownerUserId: owner };
  const catalog = createOwnedLibraryCatalog({
    db, data: { dataDir, eventDbPath: ':memory:', projectIndex },
  }, { projectDisplayName: 'Project' });
  assert.ok(catalog);
  let current = true;
  const source = {
    async caller() { return { userId: owner, viewer: { type: 'cat' as const, catId: 'codex' }, threadId: 'thread', invocationId: 'run' }; },
    async assertCurrent() { if (!current) throw new Error('revoked'); },
  };
  let narrowDuringQuery = false;
  const embedding = {
    async embedQuery() {
      if (narrowDuringQuery) writeFileSync(registry, JSON.stringify(
        manifests.map((entry) => ({ ...entry, sensitivity: 'private' })),
      ));
      return null;
    },
  };
  const search = new SearchOperations(db, embedding, source.assertCurrent);
  const federation = createOwnedPerspectiveFederation({ catalog, db, search, owner, embedding, assertCurrent: source.assertCurrent });
  const result = await dispatchPerspective(db, source, search, projectIndex, { operation: 'perspectives.run',
    input: { featureId: 'F209', slug: 'federate' },
  }, federation);
  assert.ok('steps' in result);
  assert.equal(result.actorCatId, 'codex');
  assert.ok(result.candidateAnchors.some(({ anchor }) => anchor === 'public-reference'));
  assert.ok(result.candidateAnchors.every(({ anchor }) => !anchor.startsWith('private-')));
  const graph = result.openedAnchors.find(({ sourceStepId }) => sourceStepId === 'graph');
  assert.deepEqual(graph?.readRef, {
    kind: 'file', path: 'cat-cafe://collection/world%3Apublic/Reports/Reference%20One.md', startLine: 1, endLine: 120,
  });
  const ranked = await federation.resolvePerspectiveGraph!({ anchor: 'sentinel', planId: 'F209/federate' });
  assert.equal(ranked.status, 'candidates');
  assert.equal(ranked.candidates[0]?.anchor, 'public-2');
  assert.deepEqual(await federation.resolvePerspectiveGraph!({ anchor: 'private-reference', planId: 'F209/federate' }), {
    status: 'no_match',
  });
  narrowDuringQuery = true;
  const withdrawn = await federation.searchPerspective({
    planId: 'F209/federate', query: 'sentinel', options: { dimension: 'collection', collections: ['world:public'], mode: 'hybrid' },
  });
  assert.deepEqual(withdrawn.items, []);
  current = false;
  await assert.rejects(
    federation.searchPerspective({ planId: 'F209/federate', query: 'sentinel', options: { dimension: 'library' } }),
    /revoked/,
  );
});
