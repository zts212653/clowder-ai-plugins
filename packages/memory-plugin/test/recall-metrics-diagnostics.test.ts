import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import Database from 'better-sqlite3';
import { EVIDENCE_SCHEMA_V84 } from '../dist/evidence-schema-v84.js';
import { memorySqliteBinding } from '../dist/open-memory-storage.js';
import { RecallMetricsReader } from '../dist/recall-metrics-reader.js';
import type { RecallMetricsJob } from '../src/recall-metrics-process.js';

const admit = async () => {};
const metrics = (refresh = false) => ({ operation: 'recall.metrics', input: { days: 30, refresh } });
const crossCat = { operation: 'recall.metrics.cross_cat', input: { days: 30 } };
const hash = async (path: string) =>
  createHash('sha256')
    .update(await readFile(path))
    .digest('hex');

test('the real readonly child returns the existing reports, filters and refresh behavior', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'memory-recall-report-'));
  const path = join(root, 'evidence.sqlite');
  const db = new Database(path, { nativeBinding: memorySqliteBinding() });
  const reader = new RecallMetricsReader(path);
  t.after(() => reader.close());
  db.exec(EVIDENCE_SCHEMA_V84);
  const now = Date.now();
  const insert = db.prepare(`
    INSERT INTO recall_events (recall_id, cat_id, invocation_id, tool_name, query, candidates_json, consumed_json,
      reformulated, abandoned, next_graph_resolve_after_read, token_cost, timestamp, shadow_ranking_json)
    VALUES (?, ?, ?, ?, 'private query', ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insert.run('r1', 'codex', 'i1', 'search_evidence', '[]', '[]', 1, 1, 0, 6, now - 20, null);
  insert.run(
    'r2',
    'codex',
    'i1',
    'graph_resolve',
    '[{"anchor":"a"}]',
    '[{"anchor":"a","rank":1}]',
    0,
    0,
    1,
    8,
    now - 10,
    '[{"anchor":"a","shadowRank":0}]',
  );
  // The old report includes future-dated events when they follow its lower time bound.
  insert.run(
    'r3',
    'claude',
    'i2',
    'graph_resolve',
    '[{"anchor":"b"}]',
    '[{"anchor":"b","rank":0}]',
    0,
    0,
    0,
    4,
    now + 60_000,
    '[]',
  );
  db.prepare(`
    INSERT INTO task_trajectories (trajectory_id, invocation_id, thread_id, cat_id, output_verified, created_at, updated_at)
    VALUES ('t1', 'i1', 'private-a', 'codex', 1, ?, ?), ('t2', 'i2', 'private-b', 'claude', 0, ?, ?)
  `).run(now, now, now, now);
  const before = await hash(path);

  const report = await reader.dispatch(metrics(), admit);
  assert.ok('core' in report);
  assert.equal(report.totalEvents, 3);
  assert.deepEqual(report.period.toMs - report.period.fromMs, 30 * 86_400_000);
  assert.deepEqual(report.core, {
    consumedAt3: 2 / 3,
    consumedMRR: 0.5,
    reformulationRate: 1 / 3,
    searchAbandonRate: 1 / 3,
  });
  assert.equal(report.extended.shadowConsumedMRR, 0.5);
  assert.equal(report.extended.liveOnShadowSubsetMRR, 0.75);
  assert.equal(report.extended.reformulationsBeforeConsumption, 0.5);
  assert.equal(report.extended.tokenCostPerHit, 9);
  assert.deepEqual(report.graph, { nonFirstSelectionRate: 0.5, traversalCompletion: 0.5 });
  assert.deepEqual(await reader.dispatch(crossCat, admit), {
    crossCatReformulationSpread: 0.5,
    unverifiedConsumptionRate: 0.5,
    trajectoryCount: 2,
    verifiedCount: 1,
  });
  const filtered = await reader.dispatch(
    {
      operation: 'recall.metrics',
      input: {
        days: 1,
        catId: 'codex',
        toolName: 'graph_resolve',
      },
    },
    admit,
  );
  assert.ok('filters' in filtered);
  assert.deepEqual(filtered.filters, { catId: 'codex', toolName: 'graph_resolve' });
  assert.equal(filtered.totalEvents, 1);
  assert.equal(await hash(path), before);

  try {
    insert.run('r4', 'claude', 'i2', 'graph_resolve', '[]', '[]', 0, 0, 0, 0, now, null);
    assert.deepEqual(await reader.dispatch(metrics(), admit), report);
    const refreshed = await reader.dispatch(metrics(true), admit);
    assert.ok('totalEvents' in refreshed);
    assert.equal(refreshed.totalEvents, 4);
  } finally {
    db.close();
  }
});

test('a caller cannot supply a database coordinate and absent file-backed storage is never created', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'memory-recall-unavailable-'));
  const path = join(root, 'missing-evidence.sqlite');
  const reader = new RecallMetricsReader(path);
  const memory = new RecallMetricsReader(':memory:');
  t.after(async () => {
    await reader.close();
    await memory.close();
  });
  await assert.rejects(
    reader.dispatch({ ...metrics(), input: { days: 30, databasePath: path } }, admit),
    /databasePath/,
  );
  await assert.rejects(reader.dispatch(metrics(), admit), /unable to open|does not exist|Cannot open/i);
  await assert.rejects(readFile(path), { code: 'ENOENT' });
  await assert.rejects(memory.dispatch(metrics(), admit), /file-backed evidence database/);
});

function controlledProcesses(t: TestContext) {
  const jobs: Array<{
    killed: boolean;
    child: EventEmitter;
    complete(count: number): void;
  }> = [];
  t.mock.method(childProcess, 'fork', () => {
    const child = new EventEmitter();
    const job = { killed: false, child, complete: (_count: number) => {} };
    return Object.assign(child, {
      send(input: RecallMetricsJob, callback: (error: null) => void) {
        assert.equal(input.kind, 'recall');
        const emptyCore = { consumedAt3: 0, consumedMRR: 0, reformulationRate: 0, searchAbandonRate: 0 };
        const extended = {
          readthroughAt3: 0,
          firstConsumedRankMedian: 0,
          reformulationsBeforeConsumption: 0,
          reformulateAfterExposure: 0,
          grepFallbackRate: 0,
          tokenCostPerHit: 0,
          consumedAnchorNotInPoolRate: 0,
          shadowConsumedMRR: null,
          liveOnShadowSubsetMRR: null,
        };
        job.complete = (count) => {
          child.emit('message', {
            ok: true,
            value: {
              period: { days: input.query.days, fromMs: input.toMs - input.query.days * 86_400_000, toMs: input.toMs },
              filters: { catId: input.query.catId, toolName: input.query.toolName },
              totalEvents: count,
              core: emptyCore,
              extended,
              graph: { nonFirstSelectionRate: 0, traversalCompletion: 0 },
            },
          });
        };
        jobs.push(job);
        callback(null);
      },
      kill() {
        job.killed = true;
        return true;
      },
    });
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return jobs;
}

test('same-key snapshots stay independent and a late old result cannot replace a refresh', async (t) => {
  const jobs = controlledProcesses(t);
  const reader = new RecallMetricsReader(join(tmpdir(), 'controlled-evidence.sqlite'));
  const first = reader.dispatch(metrics(), admit);
  const second = reader.dispatch(metrics(true), admit);
  await Promise.resolve();
  assert.equal(jobs.length, 2);
  jobs[1].complete(2);
  assert.ok(jobs[1].killed);
  jobs[1].child.emit('exit');
  assert.equal('totalEvents' in (await second), true);
  jobs[0].complete(1);
  jobs[0].child.emit('exit');
  const old = await first;
  assert.ok('totalEvents' in old);
  assert.equal(old.totalEvents, 1);
  const cached = await reader.dispatch(metrics(), admit);
  assert.ok('totalEvents' in cached);
  assert.equal(cached.totalEvents, 2);
  assert.equal(jobs.length, 2);
  await reader.close();
});

test('queue bounds, cancellation and exit-confirmed releases survive the Plugin cut', async (t) => {
  const jobs = controlledProcesses(t);
  const reader = new RecallMetricsReader(join(tmpdir(), 'controlled-evidence.sqlite'));
  const callers = Array.from({ length: 66 }, () => new AbortController());
  const pending = callers.map(({ signal }) =>
    reader.dispatch(metrics(true), admit, signal).catch((error: unknown) => error),
  );
  await Promise.resolve();
  assert.equal(jobs.length, 2);
  await assert.rejects(reader.dispatch(metrics(true), admit), /queue is full/);
  callers[65].abort(new Error('queued caller disconnected'));
  assert.match(String(await pending[65]), /queued caller disconnected/);
  const replacement = reader.dispatch(metrics(true), admit).catch((error: unknown) => error);
  callers[0].abort(new Error('active caller disconnected'));
  assert.match(String(await pending[0]), /active caller disconnected/);
  assert.ok(jobs[0].killed);
  assert.equal(jobs.length, 2, 'a kill request alone keeps the child slot occupied');
  jobs[0].child.emit('exit');
  assert.equal(jobs.length, 3);
  jobs[0].child.emit('close');
  assert.equal(jobs.length, 3, 'exit and close must release the slot only once');

  const closing = reader.close();
  for (const job of jobs.slice(1)) job.child.emit('close');
  await closing;
  assert.match(String(await pending[1]), /activation stopped/);
  assert.match(String(await replacement), /activation stopped/);
  await Promise.all(pending);
});

test('the request deadline includes time spent in the child queue', async (t) => {
  const jobs = controlledProcesses(t);
  const reader = new RecallMetricsReader(join(tmpdir(), 'controlled-evidence.sqlite'), 50);
  const failures = [1, 2, 3].map(() => assert.rejects(reader.dispatch(metrics(true), admit), /timed out/));
  await Promise.all(failures);
  assert.equal(jobs.length, 2);
  assert.ok(jobs.every((job) => job.killed));
  jobs.forEach((job) => job.child.emit('close'));
  await reader.close();
});
