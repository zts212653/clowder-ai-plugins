import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { memoryRecallToolUsageResult } from '@clowder-ai/plugin-memory-contract/recall';
import type { PluginActionContext } from '@clowder-ai/plugin-sdk';
import Database from 'better-sqlite3';
import { readRecallToolUsage } from '../src/operations/recall-tool-usage.js';

test('tool usage keeps the legacy 24-hour and durable V38 aggregates in the exact Owner scope', async (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  const now = Date.now();
  const statements = db.prepare(
    "INSERT INTO recall_events (recall_id, cat_id, invocation_id, tool_name, query, candidates_json, " +
    "consumed_json, reformulated, abandoned, fell_back_to_grep, timestamp, expansion_funnel_json) " +
    "VALUES (?, 'codex', 'fixture', 'search_evidence', '', '[]', ?, ?, ?, ?, ?, ?)",
  );
  const expansion = {
    schemaVersion: 1,
    cohort: 'natural_topk',
    sourceRevision: 'f332-discovery-v1',
    eligible: true,
    gateReason: 'eligible',
    followupWindow: { maxToolDistance: 20, maxWallClockMs: 300_000 },
    attempted: true,
    keyword: { probed: 1, added: 1, deduped: 0 },
    sourceThread: { probed: 0, added: 0, deduped: 0 },
    conventionEdge: { attempted: false, added: 0, deduped: 0, staleSkipped: 0 },
    presented: 1,
    hints: [{ anchor: 'F208', targetRef: { kind: 'doc', sourcePath: 'docs/fixture.md' } }],
    followed: 0,
    used: 0,
  };
  statements.run('recent-valid', '[{}]', 1, 0, 0, now, JSON.stringify(expansion));
  statements.run('old-followed', '[{}]', 1, 1, 1, now - 90_000_000, JSON.stringify({ ...expansion, followed: 1 }));
  statements.run('different-cohort', '[]', 0, 1, 0, now, JSON.stringify({
    ...expansion, sourceRevision: 'f256-health-v1', followed: 1, used: 1,
  }));
  statements.run('unproven-outcome', '[]', 0, 0, 1, now, JSON.stringify({ ...expansion, followed: 0, used: 1 }));
  statements.run('invalid-json', '[]', 0, 0, 0, now, '{');
  statements.run('broken-target', '[]', 0, 0, 0, now, JSON.stringify({
    ...expansion, hints: [{ anchor: 'F208', targetRef: { kind: 'doc', sourcePath: '' } }],
  }));
  const owner = 'fixture-owner';
  const context: PluginActionContext = {
    catId: 'user', userId: owner, threadId: 'default', invocationId: 'summary-read',
    ownerAuthProvenance: 'strict', async assertCurrent() {},
  };
  const request = { operation: 'recall.tool_usage', input: {} };
  const read = (actor: PluginActionContext) => readRecallToolUsage(db, owner, request, actor);
  await assert.rejects(read({ ...context, userId: 'foreign' }), /owner_required/);
  await assert.rejects(read({ ...context, ownerAuthProvenance: undefined }), /owner_required/);
  await assert.rejects(read({ ...context, catId: 'codex' }), /owner_required/);
  const controller = new AbortController();
  controller.abort(new Error('disabled'));
  await assert.rejects(read({
    ...context, signal: controller.signal,
    async assertCurrent() { controller.signal.throwIfAborted(); },
  }), /disabled/);
  assert.deepEqual(memoryRecallToolUsageResult.parse(await read(context)), {
    recallEventStats: { total: 5, consumed: 1, reformulated: 1, abandoned: 1, fellBackToGrep: 1 },
    expansionCounts: { presentedEvents: 2, followedEvents: 1 },
  });
});
