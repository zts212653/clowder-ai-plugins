import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import {
  type CueInvocationDeliveryReceipt,
  type CueInvocationOmission,
  type CueInvocationScope,
  type CueInvocationSeed,
  type MemoryCueInvocationPort,
  RECALL_OPPORTUNITY_CATALOG_VERSION,
} from '@clowder-ai/plugin-memory-contract/cue';
import Database from 'better-sqlite3';
import { CONTEXT_SOURCE_OPPORTUNITY_SCHEMA } from '../src/cue/preparation/preparation-schema.js';
import { createCueInvocation } from '../src/operations/cue-invocation.js';

test('Worker serializes ordered context omissions, honors the cap, and rejects a late or foreign write', async (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(CONTEXT_SOURCE_OPPORTUNITY_SCHEMA);
  const owner = 'owner';
  const cat = 'codex-sol';
  const thread = 'thread';
  const scope = { ownerUserId: owner, threadId: thread, invocationId: 'invocation' };
  const scopeKey = [owner, cat, thread].join('::');
  const now = Date.now();
  const seed = {
    kind: 'fresh_context_sources',
    producer: 'context_epoch',
    occurredAt: now - 1,
    payload: {
      sourceMessageId: 'source',
      contextEpoch: 1,
      evidence: { transition: 'fresh', reason: 'no_prior_session', evidenceRef: 'native' },
    },
  } satisfies CueInvocationSeed;
  const opportunityId =
    'memory-cue-opportunity-' +
    createHash('sha256')
      .update([seed.kind, scopeKey, 1, JSON.stringify(seed.payload.evidence), 'source'].join('\0'))
      .digest('hex')
      .slice(0, 40);
  const initial = db.prepare(`
    INSERT INTO memory_cue_context_opportunities
      (opportunity_id, scope_key, context_epoch, source_message_id, consumer_cat_id, variant,
       evidence_json, ingress_json, authority_digest, occurred_at, expires_at)
    VALUES (?, ?, 1, 'source', ?, 'fresh_context_sources', '{}', '{}', ?, ?, ?)
  `);
  initial.run(opportunityId, scopeKey, cat, 'a'.repeat(64), now - 1, now + 300_000);
  const read = (): Array<{ reason: CueInvocationOmission; at: number }> =>
    JSON.parse(db.prepare('SELECT omissions_json FROM memory_cue_context_opportunities').pluck().get() as string);
  const receipt: CueInvocationDeliveryReceipt = {
    cueId: 'cue',
    event: {
      cueId: 'cue',
      opportunityId,
      scope,
      consumerCatId: cat,
      resolverFamily: 'profile',
      sourceAnchor: 'profile:opening-primer:owner',
      sourceRevision: 'source-revision',
      axis: 'consumption',
      consumptionOutcome: 'presented',
      catalogVersion: RECALL_OPPORTUNITY_CATALOG_VERSION,
      resolverVersion: 1,
      occurredAt: now,
    },
  };
  const controller = new AbortController();
  let cancelBeforeWrite = false;
  let admission: CueInvocationScope = { phase: 'resolve', now, seeds: [seed] };
  const native: MemoryCueInvocationPort = {
    async dispatchScope() {
      return admission;
    },
    async projectCueFamily({ family }) {
      return { cues: [], omissions: family === 'profile' ? ['source_unavailable', 'source_unavailable'] : ['timeout'] };
    },
    async validateCueSource() {
      return { status: 'omitted', reason: 'source_corrected' };
    },
  };
  const dispatch = createCueInvocation(
    {
      db,
      async runWrite(work) {
        if (cancelBeforeWrite) controller.abort();
        return work();
      },
    },
    {
      async caller() {
        return {
          userId: owner,
          viewer: { type: 'cat', catId: cat },
          threadId: thread,
          invocationId: scope.invocationId,
        };
      },
      async assertCurrent() {},
    },
    native,
  );
  const resolve = () => dispatch({ operation: 'cue.invocation.resolve', input: {} });
  const validate = (signal?: AbortSignal) => dispatch({ operation: 'cue.invocation.validate', input: {} }, signal);
  await resolve();
  admission = { phase: 'validate', receipt };
  assert.deepEqual(await validate(), { current: false });
  const entries = read();
  assert.deepEqual(
    entries.map(({ reason }) => reason),
    ['source_unavailable', 'source_unavailable', 'timeout', 'source_corrected'],
  );
  assert.ok(entries.every(({ at }) => Number.isInteger(at) && at >= now && at <= Date.now()));

  db.prepare('UPDATE memory_cue_context_opportunities SET scope_key = ?').run('foreign::codex-sol::thread');
  await validate();
  assert.deepEqual(read(), entries);
  db.prepare('UPDATE memory_cue_context_opportunities SET scope_key = ?, consumer_cat_id = ?').run(
    scopeKey,
    'other-cat',
  );
  await validate();
  assert.deepEqual(read(), entries);
  db.prepare('UPDATE memory_cue_context_opportunities SET consumer_cat_id = ?').run(cat);
  cancelBeforeWrite = true;
  await assert.rejects(validate(controller.signal), { name: 'AbortError' });
  assert.deepEqual(read(), entries);
  cancelBeforeWrite = false;

  const prior = Array.from({ length: 99 }, () => ({ reason: 'duplicate', at: now }));
  db.prepare('UPDATE memory_cue_context_opportunities SET omissions_json = ?').run(JSON.stringify(prior));
  admission = { phase: 'resolve', now, seeds: [seed] };
  await resolve();
  await resolve();
  const capped = read();
  assert.equal(capped.length, 100);
  assert.deepEqual(capped.slice(0, -1), prior);
  assert.equal(capped.at(-1)?.reason, 'source_unavailable');
});
