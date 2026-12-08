import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { healthReportSchema, memoryMaintenanceResultSchema } from '@clowder-ai/plugin-memory-contract/governance';
import Database from 'better-sqlite3';

import { dispatchGovernance } from '../src/operations/governance.js';
import { SearchOperations } from '../src/operations/search.js';

test('F163 uses old evidence state, rejects a foreign owner, and records the authenticated verification actor', async (t) => {
  const db = new Database(':memory:');
  const root = mkdtempSync(join(tmpdir(), 'f163-'));
  const docsRoot = join(root, 'docs');
  const markerDir = join(docsRoot, 'markers');
  const marker = join(markerDir, 'ready.yaml');
  mkdirSync(markerDir, { recursive: true });
  writeFileSync(marker, 'id: ready\nstatus: needs_review\ncontent: |\n  Expected fixture\n', 'utf8');
  t.after(() => {
    db.close();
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
});
