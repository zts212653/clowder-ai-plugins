import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import Database from 'better-sqlite3';
import { EntityRegistryStore } from '../src/entity/EntityRegistry.js';
import { dispatchCallbackEvidence } from '../src/operations/callback-evidence.js';

test('callback evidence preserves exact relevance, pull-only hits, and suppression of configured backstop rows', async (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(await readFile(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  const insert = db.prepare(`
    INSERT INTO evidence_docs (anchor, kind, status, title, summary, keywords, updated_at, authority, activation)
    VALUES (?, ?, ?, ?, ?, ?, '2026-12-01', 'validated', ?)
  `);
  insert.run('doc:quartz', 'decision', 'active', 'Canonical decision', 'Known decision', '["Quartz"]', 'pull_only');
  insert.run('doc:other', 'plan', 'active', 'Quartz reference', 'Background', '[]', 'backstop');
  insert.run('doc:retired', 'research', 'retired', 'Quartz retired', null, '[]', 'query');
  insert.run('doc:zircon-early', 'feature', 'active', 'Early note', 'Zircon clue', '[]', 'query');
  insert.run('doc:zircon-late', 'feature', 'active', 'Later note', 'Zircon clue', '[]', 'query');
  const metric = db.prepare(`
    INSERT INTO anchor_recall_metrics (anchor, consumed_count_30d, exposure_count_30d, dormancy_days, updated_at)
    VALUES (?, ?, 40, 0, 0)
  `);
  metric.run('doc:zircon-early', 0);
  metric.run('doc:zircon-late', 35);
  db.exec("INSERT INTO evidence_fts(evidence_fts) VALUES ('rebuild')");
  const registry = new EntityRegistryStore(db);
  let human = false;
  let revoked = false;
  const source = {
    async caller() {
      return {
        userId: 'fixture-owner',
        threadId: 'fixture-thread',
        invocationId: 'fixture-invocation',
        viewer: human ? { type: 'user' as const } : { type: 'cat' as const, catId: 'codex-sol' },
      };
    },
    async assertCurrent() {
      if (revoked) throw new Error('Invocation retired');
    },
  };
  const read = (query: string) =>
    dispatchCallbackEvidence(db, registry, source, {
      operation: 'search.callback_evidence',
      input: { query, limit: 5 },
    });
  const previousCompression = process.env.F163_COMPRESSION;
  t.after(() => {
    if (previousCompression === undefined) delete process.env.F163_COMPRESSION;
    else process.env.F163_COMPRESSION = previousCompression;
  });
  process.env.F163_COMPRESSION = 'off';
  const previousRerank = process.env.F200_CONSUMPTION_RERANK;
  t.after(() => {
    if (previousRerank === undefined) delete process.env.F200_CONSUMPTION_RERANK;
    else process.env.F200_CONSUMPTION_RERANK = previousRerank;
  });
  process.env.F200_CONSUMPTION_RERANK = 'off';
  assert.equal((await read('Zircon')).results[0]?.anchor, 'doc:zircon-early');
  process.env.F200_CONSUMPTION_RERANK = 'on';
  assert.equal((await read('Zircon')).results[0]?.anchor, 'doc:zircon-late');
  process.env.F200_CONSUMPTION_RERANK = 'off';
  const available = await read('Quartz');
  assert.equal(available.degraded, false);
  assert.equal(available.results.length, 3);
  const pull = available.results.find((result) => result.anchor === 'doc:quartz');
  assert.equal(pull?.relevance.state, 'phrase');
  assert.equal(pull?.sourceType, 'decision');
  assert.deepEqual(
    available.results.map((result) => result.anchor),
    ['doc:other', 'doc:retired', 'doc:quartz'],
  );
  const exact = (await read('DOC:QUARTZ')).results[0];
  assert.equal(exact?.relevance.state, 'exact_anchor');
  assert.equal(exact?.matchRank, 'high');
  process.env.F163_COMPRESSION = 'apply';
  assert.ok((await read('Quartz')).results.every((result) => result.anchor !== 'doc:other'));
  human = true;
  await assert.rejects(read('Quartz'), /callback scope required/);
  human = false;
  revoked = true;
  await assert.rejects(read('Quartz'), /Invocation retired/);
});
