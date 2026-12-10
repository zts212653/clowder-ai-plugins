import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import type { MemoryRecallLifecycleRequest } from '@clowder-ai/plugin-memory-contract/recall';
import Database from 'better-sqlite3';
import { EVIDENCE_SCHEMA_V84 } from '../dist/evidence-schema-v84.js';
import { createOwnedRecallLifecycleSource, dispatchRecallLifecycle } from '../dist/operations/recall-lifecycle.js';
import { memorySqliteBinding } from '../dist/open-memory-storage.js';

const now = 1_800_000_000_000;
const from = now - 7 * 86_400_000;
const window = { days: 7, from, to: now };
const assertCurrent = async () => {};
const source = (threadIds: string[]) => ({ assertCurrent, admitRecallLifecycle: async () => ({ threadIds }) });
const ledger = { operation: 'recall.ledger', input: { days: 7 } } as const;
const threeAxis = { operation: 'recall.lifecycle.three_axis', input: { days: 7 } } as const;
const verification = { operation: 'recall.lifecycle.verification_events', input: { days: 7, limit: 10 } } as const;
const traces = { operation: 'recall.lifecycle.traces', input: { days: 7, limit: 10 } } as const;

function setup(t: TestContext) {
  t.mock.method(Date, 'now', () => now);
  const db = new Database(':memory:', { nativeBinding: memorySqliteBinding() });
  t.after(() => db.close());
  db.exec(EVIDENCE_SCHEMA_V84);
  const trace = db.prepare(`
    INSERT INTO lifecycle_traces (trace_id, kind, category, source_family, thread_id, target_anchor, query_text,
      verdict, payload_json, observed_at, created_at)
    VALUES (?, ?, ?, 'search_evidence', ?, ?, ?, ?, ?, ?, '2026-01-01')
  `);
  trace.run('harm', 'harmful_consumption', 'stale-pointer', 'owned', 'a', null, null, '{}', from);
  trace.run('zero', 'unmet_demand', 'true_zero', 'owned', 'a', 'owner query', null, '{}', now - 400);
  trace.run('missing', 'unmet_demand', 'null_count', 'owned', 'a', null, null, '{}', now - 300);
  trace.run('own-proof', 'verification', null, 'owned', 'a', null, 'confirmed', '{"id":"owner-evidence"}', now - 200);
  trace.run(
    'other-proof',
    'verification',
    null,
    'foreign',
    'a',
    'foreign query',
    'refuted',
    '{"id":"foreign-evidence"}',
    now - 150,
  );
  trace.run('upper-exclusive', 'verification', null, 'owned', 'a', 'exclusive query', 'refuted', '{}', now);
  trace.run('too-old', 'harmful_consumption', null, 'owned', 'a', null, null, '{}', from - 1);
  const recall = db.prepare(`
    INSERT INTO recall_events (recall_id, cat_id, invocation_id, tool_name, query, candidates_json, consumed_json,
      timestamp, thread_id, inspected, outcome)
    VALUES (?, 'cat', 'inv', 'search_evidence', 'query', '[]', '[]', ?, ?, ?, ?)
  `);
  recall.run('ignored', now - 10, 'owned', 0, 'ignored');
  recall.run('used', now + 10, 'owned', 1, 'used');
  recall.run('foreign', now - 15, 'foreign', 1, 'used');
  return db;
}

test('F263 keeps every read within admitted threads and preserves projection and time bounds', async (t) => {
  const db = setup(t);
  const admitted: MemoryRecallLifecycleRequest[] = [];
  const owner = {
    assertCurrent,
    admitRecallLifecycle: async (request: MemoryRecallLifecycleRequest) => {
      admitted.push(request);
      return { threadIds: ['owned'] };
    },
  };
  assert.deepEqual(await dispatchRecallLifecycle(db, owner, ledger), {
    ...window,
    rows: [{ source: 'pull', surface: 'search_evidence', presented: 2, inspected: 1, used: 1 }],
  });
  const axes = await dispatchRecallLifecycle(db, owner, threeAxis);
  assert.ok('harmfulConsumption' in axes);
  assert.deepEqual(axes.harmfulConsumption, { value: 1, maturity: 'measured', reason: null });
  assert.equal(axes.unmetDemandLowerBound.value, 1);
  assert.equal(axes.unmetDemandLowerBound.maturity, 'lower-bound');
  assert.deepEqual(axes.attentionCost, { value: 1, maturity: 'measured', reason: null });
  assert.deepEqual(
    await dispatchRecallLifecycle(db, owner, { ...verification, input: { ...verification.input, targetAnchor: 'a' } }),
    {
      ...window,
      events: [
        {
          eventId: 'own-proof',
          target: 'a',
          claimKind: null,
          checkSource: null,
          observedAt: now - 200,
          verdict: 'confirmed',
          evidence: { id: 'owner-evidence' },
        },
      ],
    },
  );
  const selected = await dispatchRecallLifecycle(db, owner, {
    ...traces,
    input: { days: 7, limit: 1, kind: 'unmet_demand', category: 'true_zero', sourceFamily: 'search_evidence' },
  });
  assert.ok('traces' in selected);
  assert.deepEqual(
    selected.traces.map((trace) => [trace.traceId, trace.threadId, trace.queryText]),
    [['zero', 'owned', 'owner query']],
  );
  assert.deepEqual(
    admitted.map((request) => request.operation),
    [ledger.operation, threeAxis.operation, verification.operation, traces.operation],
  );
  await assert.rejects(
    dispatchRecallLifecycle(db, owner, { ...traces, input: { ...traces.input, threadIds: ['foreign'] } }),
    /threadIds/,
  );
  assert.equal(admitted.length, 4);
});

test('empty admission and pre-lifecycle layouts keep distinct legacy no-data responses', async (t) => {
  const db = setup(t);
  const empty = source([]);
  assert.deepEqual(await dispatchRecallLifecycle(db, empty, ledger), { ...window, rows: [] });
  assert.deepEqual(await dispatchRecallLifecycle(db, empty, verification), { ...window, events: [] });
  assert.deepEqual(await dispatchRecallLifecycle(db, empty, traces), { ...window, traces: [] });
  const denied = await dispatchRecallLifecycle(db, empty, threeAxis);
  assert.ok('harmfulConsumption' in denied);
  assert.equal(denied.harmfulConsumption.reason, '无可访问的 thread。');

  const old = new Database(':memory:', { nativeBinding: memorySqliteBinding() });
  t.after(() => old.close());
  const owner = source(['owned']);
  const uninitialized = await dispatchRecallLifecycle(old, owner, threeAxis);
  assert.ok('harmfulConsumption' in uninitialized);
  assert.equal(uninitialized.attentionCost.reason, 'lifecycle_traces 表尚未初始化。');
  assert.deepEqual(await dispatchRecallLifecycle(old, owner, verification), { ...window, events: [] });
  assert.deepEqual(await dispatchRecallLifecycle(old, owner, traces), { ...window, traces: [] });
});

test('revocation prevents a prepared lifecycle read from returning evidence', async (t) => {
  const db = setup(t);
  await assert.rejects(
    dispatchRecallLifecycle(
      db,
      {
        ...source(['owned']),
        assertCurrent: async () => {
          throw new Error('call revoked');
        },
      },
      traces,
    ),
    /call revoked/,
  );
});

test('native lifecycle keeps only exact invocation-backed rows from a shared owner-indexed thread', async (t) => {
  const db = setup(t);
  const addRecall = db.prepare(`
    INSERT INTO recall_events (recall_id, source_event_id, cat_id, invocation_id, tool_name, query, candidates_json,
      consumed_json, timestamp, thread_id, inspected, outcome)
    VALUES (?, ?, 'cat', ?, 'search_evidence', 'query', '[]', '[]', ?, 'shared', 1, ?)
  `);
  addRecall.run('owned-shared', 'source-own', 'own-invocation', now - 10, 'ignored');
  addRecall.run('foreign-shared', 'source-other', 'foreign-invocation', now - 15, 'used');
  addRecall.run('wrong-thread', 'source-moved', 'relocated-invocation', now - 20, 'used');
  addRecall.run('no-stable-invocation', 'source-legacy', '', now - 30, 'used');
  const addTrace = db.prepare(`
    INSERT INTO lifecycle_traces (trace_id, kind, category, source_family, thread_id, recall_id, source_event_id,
      observed_at, payload_json, created_at)
    VALUES (?, ?, 'true_zero', 'search_evidence', 'shared', ?, ?, ?, '{}', '2026-01-01')
  `);
  addTrace.run('proved-by-recall', 'unmet_demand', 'owned-shared', null, now - 11);
  addTrace.run('proved-by-source', 'verification', null, 'source-own', now - 12);
  addTrace.run('foreign-trace', 'harmful_consumption', 'foreign-shared', 'source-other', now - 13);
  addTrace.run('conflicting-lineage', 'harmful_consumption', 'foreign-shared', 'source-own', now - 14);
  addTrace.run('unproved-history', 'verification', null, null, now - 15);
  let userId = 'owner';
  let revoked = false;
  let revokeOnBinding = false;
  const native = createOwnedRecallLifecycleSource(
    'owner',
    {
      async caller() {
        return { userId, viewer: { type: 'user' as const }, invocationId: 'request', threadId: 'default' };
      },
      async assertCurrent() {
        if (revoked) throw new Error('scope revoked');
      },
    },
    {
      async list() {
        return [
          ['owned', 'owner'],
          ['shared', 'system'],
          ['foreign', 'other'],
        ].map(([id, createdBy]) => ({
          id,
          createdBy,
          title: null,
          createdAt: 0,
          lastActiveAt: 0,
          deepLinkUrl: '/thread/' + id,
          preferredCats: [],
          featureRefs: [],
        }));
      },
      async invocationBinding(invocationId) {
        if (revokeOnBinding) revoked = true;
        if (invocationId === 'own-invocation') return { kind: 'owned', threadId: 'shared' };
        if (invocationId === 'relocated-invocation') return { kind: 'owned', threadId: 'owned' };
        return { kind: 'foreign' };
      },
    },
  );
  assert.ok(native);
  assert.deepEqual(await dispatchRecallLifecycle(db, native, ledger), {
    ...window,
    rows: [{ source: 'pull', surface: 'search_evidence', presented: 3, inspected: 2, used: 1 }],
  });
  const axes = await dispatchRecallLifecycle(db, native, threeAxis);
  assert.ok('harmfulConsumption' in axes);
  assert.equal(axes.harmfulConsumption.value, 1);
  assert.equal(axes.unmetDemandLowerBound.value, 2);
  assert.equal(axes.attentionCost.value, 2);
  const checks = await dispatchRecallLifecycle(db, native, verification);
  assert.ok('events' in checks);
  assert.deepEqual(
    checks.events.map(({ eventId }) => eventId),
    ['proved-by-source', 'own-proof'],
  );
  const tracePage = await dispatchRecallLifecycle(db, native, traces);
  assert.ok('traces' in tracePage);
  assert.deepEqual(
    tracePage.traces.filter(({ threadId }) => threadId === 'shared').map(({ traceId }) => traceId),
    ['proved-by-recall', 'proved-by-source'],
  );
  userId = 'other-owner';
  await assert.rejects(dispatchRecallLifecycle(db, native, traces), /recall_owner_required/);
  userId = 'owner';
  revokeOnBinding = true;
  await assert.rejects(dispatchRecallLifecycle(db, native, traces), /scope revoked/);
});
