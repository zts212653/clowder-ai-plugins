import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import { rankCallbackConsumption } from '../src/operations/callback-evidence-ranking.js';
import type { DocRow } from '../src/operations/evidence-database.js';
import { recordInvocationRecall } from '../src/operations/recall-observation.js';
import { createRecallShadowStore } from '../src/operations/recall-shadow-store.js';
import { provisionEvidence } from '../src/provision-evidence.js';

const scope = { ownerUserId: 'owner', threadId: 'thread', invocationId: 'invocation', catId: 'codex' };

test('ranking preserves shadow/on opposition and writes only an exact invocation comparison', async () => {
  const db = new Database(':memory:');
  const previous = process.env.F200_CONSUMPTION_RERANK;
  try {
    provisionEvidence(db);
    const insert = db.prepare(`
      INSERT INTO evidence_docs(anchor,kind,status,title,updated_at,authority,first_indexed_at)
      VALUES (?, 'feature', 'active', ?, ?, 'observed', ?)
    `);
    const observed = new Date().toISOString();
    const early = Date.now() - 86400000 * 60;
    insert.run('baseline-low', 'Low result', observed, early);
    insert.run('consumed-high', 'High result', observed, early);
    db.prepare(`INSERT INTO anchor_recall_metrics(anchor,consumed_count_30d,exposure_count_30d,dormancy_days,updated_at)
      VALUES('consumed-high',9,10,0,?)`).run(observed);
    const rows = db.prepare("SELECT * FROM evidence_docs ORDER BY CASE anchor WHEN 'baseline-low' THEN 0 ELSE 1 END")
      .all() as DocRow[];
    const baseline = rows.map(({ anchor }) => anchor);
    process.env.F200_CONSUMPTION_RERANK = 'off';
    assert.deepEqual(rankCallbackConsumption(db, rows, new Set()), { live: rows });
    process.env.F200_CONSUMPTION_RERANK = 'shadow';
    const shadow = rankCallbackConsumption(db, rows, new Set());
    assert.deepEqual(shadow.live.map(({ anchor }) => anchor), baseline);
    assert.deepEqual(shadow.shadow?.map(({ anchor }) => anchor), [...baseline].reverse());
    process.env.F200_CONSUMPTION_RERANK = 'on';
    const on = rankCallbackConsumption(db, rows, new Set());
    assert.deepEqual(on.live.map(({ anchor }) => anchor), [...baseline].reverse());
    assert.deepEqual(on.shadow?.map(({ anchor }) => anchor), baseline);

    const store = createRecallShadowStore();
    assert.ok(shadow.shadow);
    store.record(scope, baseline, shadow.shadow);
    assert.equal(store.lookup({ ...scope, invocationId: 'other' })(baseline), undefined);
    assert.equal(store.lookup({ ...scope, ownerUserId: 'foreign' })(baseline), undefined);
    const caller = { ...scope, userId: scope.ownerUserId, assertCurrent: async () => {} };
    const storage = { db, runWrite: async <T>(work: () => T | Promise<T>) => work() };
    await recordInvocationRecall(storage, { ...scope, events: [{
      timestamp: Date.now(), turnIndex: 1, status: 'success', toolName: 'search_evidence', toolUseId: 'tool',
      result: { count: 2, status: 'counted', references: baseline.map((anchor, rank) => ({ anchor, rank })) },
    }] }, caller, [], store.lookup(scope));
    assert.deepEqual(JSON.parse(String(db.prepare('SELECT shadow_ranking_json FROM recall_events').pluck().get())), shadow.shadow);
    store.finish(scope);
    assert.equal(store.lookup(scope)(baseline), undefined);
  } finally {
    if (previous === undefined) delete process.env.F200_CONSUMPTION_RERANK;
    else process.env.F200_CONSUMPTION_RERANK = previous;
    db.close();
  }
});
