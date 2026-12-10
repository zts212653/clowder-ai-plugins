import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { mkdtempSync, mkdirSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { governanceErrorSchema, healthReportSchema, memoryMaintenanceResultSchema } from '@clowder-ai/plugin-memory-contract/governance';
import Database from 'better-sqlite3';

import { DuplicateScanner } from '../src/governance/f163-duplicate-scanner.js';
import { queryReviewQueue } from '../src/governance/f163-review-queue.js';
import { initializeThreadRecallCheckpoint, reconcileOwnedThreadRecalls } from '../src/operations/owned-thread-recall-recovery.js';
import { gatherDiskAnchors } from '../src/governance/governance-source-files.js';
import { dispatchGovernance } from '../src/operations/governance.js';
import { SearchOperations } from '../src/operations/search.js';

test('F163 never projects historical thread summaries or titles before their visibility check', async (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(await readFile(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  db.exec(`
    INSERT INTO evidence_docs(anchor,kind,title,status,summary,updated_at,verified_at,review_cycle_days,summary_of_anchor,source_ids)
      VALUES ('thread-private','thread','Confidential historical title','active','Confidential historical text','today','2020-01-01',60,NULL,NULL),
             ('thread-published','thread','Confidential historical title','active','Confidential historical text','today','2020-01-01',60,NULL,NULL),
             ('CS-17','lesson','Published rollup','active','','today',NULL,NULL,'sg-17','["thread-private","thread-published"]');
    INSERT INTO evidence_passages(doc_anchor,passage_id,content,created_at)
      VALUES ('thread-private','msg-source','Confidential historical text','today'),
             ('thread-published','msg-source','Confidential historical text','today');
  `);
  initializeThreadRecallCheckpoint(db);
  const storage = { db, async runWrite<T>(work: () => T | Promise<T>) { return work(); } };
  const source = {
    async caller() { return { userId: 'owner', viewer: { type: 'user' as const }, threadId: 't', invocationId: 'i' }; },
    async assertCurrent() {},
  };
  const search = new SearchOperations(db, undefined, source.assertCurrent);
  const expand = () => dispatchGovernance(
    storage, source, 'owner', { operation: 'f163.expand', input: { anchor: 'CS-17' } }, { docsRoot: tmpdir() }, search,
  );
  const pending = await expand();
  assert.ok('sources' in pending);
  assert.deepEqual(pending.sources, []);
  assert.deepEqual(queryReviewQueue(db), []);
  assert.deepEqual(new DuplicateScanner().scan(db, { kinds: ['thread'] }), []);
  await reconcileOwnedThreadRecalls(storage, async (threadId) => ({
    kind: 'inspect', published: threadId === 'published',
    visibility: threadId === 'published' ? 'published' : 'recalled', message: null,
  }));
  const checked = await expand();
  assert.ok('sources' in checked && checked.sources);
  assert.equal(checked.sources.find(({ anchor }) => anchor === 'thread-private')?.title, 'Thread private');
  assert.equal(checked.sources.find(({ anchor }) => anchor === 'thread-published')?.title, 'Confidential historical title');
});
test('F163 uses old evidence state, rejects a foreign owner, and records the authenticated verification actor', async (t) => {
  const db = new Database(':memory:');
  const root = mkdtempSync(join(tmpdir(), 'f163-'));
  const docsRoot = join(root, 'docs');
  const markerDir = join(docsRoot, 'markers');
  const marker = join(markerDir, 'ready.yaml');
  mkdirSync(markerDir, { recursive: true });
  writeFileSync(marker, 'id: ready\nstatus: needs_review\ncontent: |\n  Expected fixture\n', 'utf8');
  t.after(() => {
    if (db.open) db.close();
    rmSync(marker);
    rmdirSync(markerDir);
    rmdirSync(docsRoot);
    rmdirSync(root);
  });
  db.exec(`
    CREATE TABLE evidence_docs (anchor TEXT PRIMARY KEY, kind TEXT, status TEXT, title TEXT, summary TEXT,
      keywords TEXT, source_path TEXT, authority TEXT, activation TEXT, contradicts TEXT,
      verified_at TEXT, review_cycle_days INTEGER, review_status TEXT, summary_of_anchor TEXT,
      source_ids TEXT, invalid_at TEXT);
    CREATE TABLE edges (from_anchor TEXT, to_anchor TEXT);
    CREATE TABLE f163_logs (log_type TEXT, variant_id TEXT, effective_flags TEXT, payload TEXT, created_at TEXT, origin TEXT);
    INSERT INTO evidence_docs (anchor, kind, status, title, source_path, authority, activation, review_status)
      VALUES ('F188','feature','active','Report','features/F188.md','candidate','query','needs_review');
  `);
  let callerId = 'other';
  let userViewer = false;
  const source = {
    async caller() { return {
      userId: callerId, viewer: userViewer ? { type: 'user' as const } : { type: 'cat' as const, catId: 'codex' },
      threadId: 'thread', invocationId: 'turn',
    }; },
    async assertCurrent() {},
  };
  const dispatch = (value: unknown) => dispatchGovernance(
    { db, async runWrite<T>(task: () => T | Promise<T>) { return task(); } },
    source, 'owner', value, { docsRoot },
    new SearchOperations(db, undefined, source.assertCurrent),
  );
  const verification = { operation: 'f163.verification.action', input: { anchor: 'F188', action: 'confirm', actor: 'fake-user' } };
  assert.deepEqual(await dispatch(verification), { status: 403, error: 'The configured owner is required' });
  callerId = 'owner';
  assert.deepEqual(await dispatch(verification), { ok: true, previousStatus: 'needs_review', newStatus: 'reviewed' });
  assert.equal(JSON.parse(String(db.prepare('SELECT payload FROM f163_logs').pluck().get())).actor, 'codex');
  assert.equal(db.prepare('SELECT review_status FROM evidence_docs').pluck().get(), 'reviewed');
  userViewer = true;
  const report = healthReportSchema.parse(await dispatch({ operation: 'f163.health_report', input: {} }));
  assert.equal(report.totalDocs, 1);
  assert.deepEqual(report.byAuthority, { candidate: 1 });
  assert.deepEqual(report.knowledgeFeed, { pendingCount: 1, needsReviewCount: 1 });
  assert.deepEqual(report.staleAnchors, { count: 1, items: [{ anchor: 'F188', sourcePath: 'features/F188.md' }] });
  db.exec("INSERT INTO edges VALUES ('F188','absent')");
  const maintenance = memoryMaintenanceResultSchema.parse(await dispatch({ operation: 'f163.maintenance', input: {} }));
  assert.ok('checks' in maintenance);
  assert.deepEqual(maintenance.checks.map(({ key, count }) => [key, count]), [
    ['constitutional', 1], ['contradictions', 0], ['overdue', 0], ['unverified', 0], ['stale', 1], ['orphan', 1],
  ]);
  assert.equal(maintenance.pendingChecks, 3);
  assert.equal(maintenance.passedChecks, 3);
  assert.equal('knowledgeFeed' in maintenance, false);
  assert.equal(JSON.stringify(maintenance).includes('F188'), false);
  db.close();
  await assert.rejects(dispatch({ operation: 'f163.maintenance', input: {} }), /database connection is not open/i);
});

test('F163 audit preserves flag gates, controversy hits, review writes and overdue queue on old evidence', async (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE evidence_docs (anchor TEXT PRIMARY KEY, kind TEXT, status TEXT, title TEXT, verified_at TEXT,
      review_cycle_days INTEGER, invalid_at TEXT);
    CREATE TABLE f163_logs (log_type TEXT, variant_id TEXT, effective_flags TEXT, payload TEXT, created_at TEXT, origin TEXT);
    INSERT INTO evidence_docs VALUES ('LL-OLD', 'lesson', 'active', 'Retained evidence', '2020-01-01', 90, NULL);
  `);
  const assertCurrent = async () => {};
  const search = new SearchOperations(db, undefined, assertCurrent);
  const lookup = t.mock.method(search, 'query', async ({ query }: Parameters<SearchOperations['query']>[0]) => ({
    query,
    degraded: false,
    hits: [{ anchor: 'LL-OLD', kind: 'lesson', title: 'Retained evidence', snippet: 'Index history', rank: 1 }],
  }));
  const source = {
    async caller() {
      return { userId: 'owner', viewer: { type: 'user' as const }, threadId: '', invocationId: '' };
    },
    assertCurrent,
  };
  const dispatch = (operation: string, input: unknown = {}) => dispatchGovernance(
    { db, async runWrite<T>(task: () => T | Promise<T>) { return task(); } },
    source, 'owner', { operation, input }, { docsRoot: '' }, search,
  );
  const contradiction = { title: 'Retained evidence', summary: 'Index history', kind: 'lesson' };
  const flags = ['F163_CONTRADICTION_DETECTION', 'F163_REVIEW_QUEUE', 'F163_COMPRESSION'];
  const saved = flags.map((name) => process.env[name]);
  t.after(() => flags.forEach((name, index) => {
    const value = saved[index];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }));
  for (const name of flags) process.env[name] = 'off';
  assert.equal(governanceErrorSchema.parse(await dispatch('f163.contradictions.check', contradiction)).status, 403);
  assert.equal(governanceErrorSchema.parse(await dispatch('f163.review_queue')).status, 403);
  assert.equal(governanceErrorSchema.parse(await dispatch('f163.compress.scan')).status, 403);
  assert.equal(governanceErrorSchema.parse(await dispatch('f163.compress.apply', {
    sourceAnchors: ['LL-OLD', 'LL-SECOND'], summaryTitle: 'Summary', summarySummary: 'Condensed', rationale: 'Fixture',
  })).status, 403);
  assert.equal(lookup.mock.callCount(), 0);

  process.env.F163_CONTRADICTION_DETECTION = 'apply';
  process.env.F163_REVIEW_QUEUE = 'apply';
  const checked = await dispatch('f163.contradictions.check', contradiction);
  assert.ok('hits' in checked);
  assert.deepEqual(checked.hits?.map(({ anchor, reason }) => ({ anchor, reason })), [
    { anchor: 'LL-OLD', reason: 'lexical_overlap' },
  ]);
  assert.equal(db.prepare("SELECT log_type FROM f163_logs").pluck().get(), 'contradiction_check');
  const reviewed = await dispatch('f163.review_queue');
  assert.ok('items' in reviewed);
  assert.deepEqual(reviewed.items?.map(({ anchor, staleness }) => ({ anchor, staleness })), [
    { anchor: 'LL-OLD', staleness: 'overdue' },
  ]);
  const reason = 'Evidence changed';
  assert.deepEqual(await dispatch('f163.flag_review', { anchor: 'LL-OLD', reason }), {
    ok: true, anchor: 'LL-OLD', previousStatus: 'active', newStatus: 'review', reason,
  });
  assert.equal(db.prepare('SELECT status FROM evidence_docs').pluck().get(), 'review');
  assert.deepEqual(await dispatch('f163.flag_review', { anchor: 'absent', reason }), {
    status: 404, error: 'Anchor not found: absent',
  });
});

test('F163 records sticky search cohorts and replay metadata through the owned write queue', async (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE f163_cohorts (thread_id TEXT PRIMARY KEY, variant_id TEXT, assigned_at TEXT);
    CREATE TABLE f163_logs (log_type TEXT, variant_id TEXT, effective_flags TEXT, payload TEXT, created_at TEXT, origin TEXT DEFAULT 'user');
    INSERT INTO f163_cohorts VALUES ('retained-thread', '0123456789ab', '2026-01-01');
  `);
  let owner = 'other';
  let writes = 0;
  let revoked = false;
  const source = {
    async caller() { return { userId: owner, viewer: { type: 'user' as const }, threadId: '', invocationId: '' }; },
    async assertCurrent() { if (revoked) throw new Error('scope revoked'); },
  };
  const dispatch = (input: unknown) => dispatchGovernance({
    db,
    async runWrite<T>(task: () => T | Promise<T>) {
      writes += 1;
      if (writes === 4) revoked = true;
      return task();
    },
  }, source, 'owner', { operation: 'f163.search_experiment', input }, { docsRoot: '' },
  new SearchOperations(db, undefined, source.assertCurrent));
  const flags = {
    authorityBoost: 'on', alwaysOnInjection: 'off', retrievalRerank: 'shadow',
    compression: 'off', promotionGate: 'off', contradictionDetection: 'off', reviewQueue: 'off',
  };
  const capture = {
    origin: 'eval',
    search: { query: 'review history', resultCount: 1, resolverVersion: 'retained', limit: 5, scope: 'docs',
      dimension: 'library', collections: ['project:cat-cafe'],
      topKPerCollection: { 'project:cat-cafe': { count: 1, anchors: ['F188'] } } },
    rerank: { taskContext: { activeFeatureIds: ['F188'], truthSourceRef: null, recentArtifactRefs: [] },
      before: ['F188'], after: ['F188'], scores: [1] },
  };
  assert.deepEqual(await dispatch({ flags, capture }), { status: 403, error: 'The configured owner is required' });
  assert.equal(writes, 0);
  owner = 'owner';
  const first = await dispatch({ flags, threadId: 'new-thread' });
  assert.ok('variantId' in first);
  assert.equal(db.prepare('SELECT count(*) FROM f163_logs').pluck().get(), 0);
  assert.deepEqual(await dispatch({ flags: { ...flags, authorityBoost: 'shadow' }, threadId: 'new-thread' }), first);
  assert.deepEqual(await dispatch({ flags, threadId: 'retained-thread', capture }), { variantId: '0123456789ab' });
  const rows = db.prepare('SELECT log_type, variant_id, origin, payload FROM f163_logs ORDER BY rowid').all() as
    { log_type: string; variant_id: string; origin: string; payload: string }[];
  assert.deepEqual(rows.map(({ payload, ...row }) => ({ ...row, payload: JSON.parse(payload) })), [
    { log_type: 'search', variant_id: '0123456789ab', origin: 'eval', payload: capture.search },
    { log_type: 'salience_rerank', variant_id: '0123456789ab', origin: 'user',
      payload: { query: 'review history', resultCount: 1, salienceRerank: capture.rerank } },
  ]);
  await assert.rejects(dispatch({ flags, threadId: 'revoked-thread', capture }), /scope revoked/);
  assert.equal(db.prepare("SELECT count(*) FROM f163_cohorts WHERE thread_id = 'revoked-thread'").pluck().get(), 0);
  assert.equal(db.prepare('SELECT count(*) FROM f163_logs').pluck().get(), 2);
});

test('orphan repair reads configured roadmap and feature anchors from the same admitted root', (t) => {
  const docsRoot = mkdtempSync(join(tmpdir(), 'f163-anchors-'));
  const features = join(docsRoot, 'features');
  const roadmap = join(docsRoot, 'roadmap.md');
  const configuration = { docsRoot, roadmapPath: 'docs/roadmap.md' };
  t.after(() => {
    rmSync(roadmap, { force: true });
    for (const filename of ['F042.md', 'F188-library.md', 'README.md']) rmSync(join(features, filename));
    rmdirSync(features);
    rmdirSync(docsRoot);
  });
  assert.equal(gatherDiskAnchors({ docsRoot }), undefined);
  assert.equal(gatherDiskAnchors(configuration), undefined);
  mkdirSync(features);
  for (const filename of ['F042.md', 'F188-library.md', 'README.md']) writeFileSync(join(features, filename), '');
  assert.equal(gatherDiskAnchors(configuration), undefined);
  writeFileSync(roadmap, '| F038 | fixture |\nExample F999 outside a table row\n');
  assert.deepEqual(gatherDiskAnchors(configuration), new Set(['F042', 'F188', 'F038']));
});
