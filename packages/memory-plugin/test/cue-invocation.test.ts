import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  type CueInvocationScope,
  type CueInvocationSeed,
  type MemoryCueInvocationPort,
  RECALL_OPPORTUNITY_CATALOG_VERSION,
  cueEnvelopeV1Schema,
  cueInvocationOutputSchemas,
} from '@clowder-ai/plugin-memory-contract/cue';
import Database from 'better-sqlite3';
import { createCueInvocation } from '../src/operations/cue-invocation.js';

const ownerUserId = 'owner';
const threadId = 'topic';
const invocationId = 'invocation';
const consumerCatId = 'codex-sol';
const now = 400_000;
const primer = 'private current opener';
const history = 'historical opening summary';

test('F287 selects exact catalog clues and uses one native source account before confirmed SQL journaling', async (t) => {
  const db = new Database(':memory:');
  db.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  t.after(() => db.close());
  const opening = {
    kind: 'thread_opened',
    producer: 'owner_message',
    occurredAt: now - 1,
    payload: { sourceMessageId: 'opening' },
  } satisfies CueInvocationSeed;
  const fresh = {
    kind: 'fresh_context_sources',
    producer: 'context_epoch',
    occurredAt: now - 1,
    payload: {
      sourceMessageId: 'opening',
      contextEpoch: 9,
      evidence: { transition: 'fresh', reason: 'no_prior_session', evidenceRef: 'native-fresh' },
    },
  } satisfies CueInvocationSeed;
  let scope: CueInvocationScope = {
    phase: 'resolve',
    now,
    seeds: [opening, opening, fresh, { ...fresh, occurredAt: 1 }],
  };
  const projections: Array<[string, number | undefined]> = [];
  const omissions: string[] = [];
  const contexts: Array<{ opportunityIds: readonly string[]; generationId: string }> = [];
  let validateResult: Awaited<ReturnType<MemoryCueInvocationPort['validateCueSource']>> = { status: 'ready' };
  const native: MemoryCueInvocationPort = {
    async dispatchScope() {
      return scope;
    },
    async projectCueFamily(input) {
      const { opportunity, family, contextReserveMs, expiresAt } = input;
      projections.push([family, contextReserveMs]);
      const cue = cueEnvelopeV1Schema.parse({
        v: 1,
        cueId: family,
        opportunityId: opportunity.opportunityId,
        catalogVersion: RECALL_OPPORTUNITY_CATALOG_VERSION,
        resolverFamily: family,
        resolverVersion: 1,
        whyNow: 'fixture match',
        title: 'Fixture title',
        summary: family === 'profile' ? primer : history,
        source: {
          anchor: family === 'profile' ? 'profile:opening-primer:owner' : 'overview:topic',
          revision: 'revision-current',
          visibility: 'owner_private',
        },
        drill: { family, handle: 'opaque-tool-handle' },
        scope: opportunity.scope,
        invalidators: ['source_corrected', 'source_forgotten', 'scope_revoked', 'superseded', 'expired'],
        expiresAt,
      });
      if (family === 'project_knowledge') throw new Error('fixture source projection unavailable');
      return {
        cues: [cue, { ...cue, cueId: 'foreign', scope: { ...opportunity.scope, ownerUserId: 'different' } }],
        omissions: [],
      };
    },
    async validateCueSource() {
      return validateResult;
    },
    async recordCueOmission({ reason }) {
      omissions.push(reason);
    },
    async commitCueContexts(command) {
      assert.equal(db.prepare('SELECT COUNT(*) FROM memory_cue_events').pluck().get(), 2);
      contexts.push(command);
    },
  };
  const source = {
    async caller() {
      return { viewer: { type: 'cat' as const, catId: consumerCatId }, userId: ownerUserId, threadId, invocationId };
    },
    async assertCurrent() {},
  };
  const dispatch = createCueInvocation({ db, runWrite: async (work) => work() }, source, native);
  const run = (operation: string, signal?: AbortSignal) => dispatch({ operation, input: {} }, signal);
  const output = cueInvocationOutputSchemas['cue.invocation.resolve'].parse(await run('cue.invocation.resolve'));
  assert.deepEqual(projections, [
    ['thread_overview', undefined],
    ['profile', 200],
    ['project_knowledge', 200],
  ]);
  assert.equal(output.admittedOpportunityIds.length, 2);
  assert.equal(output.omittedOpportunityIds.length, 2);
  assert.equal(output.omittedOpportunityIds[0], output.admittedOpportunityIds[0]);
  assert.equal(output.deliveryReceipts.length, 2);
  assert.match(output.promptSegment, /<memory-cue v="1" cue-id="thread_overview"/);
  assert.ok(output.promptSegment.includes(history));
  assert.ok(!output.promptSegment.includes(primer));
  const [over, profile] = output.presentationEnvelopes;
  assert.equal(over.admission.presentationPolicyRef, 'F321.ThreadOpeningClue');
  assert.equal(over.validateSource, false);
  assert.match(over.segments.clue ?? '', /<thread-opening-clue /);
  assert.equal(profile.admission.presentationPolicyRef, 'F332.ProfileOpeningReference');
  assert.equal(
    profile.admission.subjectKey,
    `memory-cue:profile:profile:opening-primer:owner:consumer:${consumerCatId}`,
  );
  assert.equal(profile.validateSource, true);
  assert.ok(profile.segments.clue?.startsWith(primer));
  assert.ok(!profile.segments.pointer.includes(primer));
  assert.equal(db.prepare('SELECT COUNT(*) FROM memory_cue_events').pluck().get(), 0);
  assert.deepEqual(omissions, ['source_unavailable']);

  scope = { phase: 'validate', receipt: profile.receipt };
  assert.deepEqual(await run('cue.invocation.validate'), { current: true });
  validateResult = { status: 'omitted', reason: 'source_corrected' };
  assert.deepEqual(await run('cue.invocation.validate'), { current: false });
  assert.deepEqual(omissions, ['source_unavailable', 'source_corrected']);
  const confirmation = { generationId: 'exact-native-generation', evidenceRef: 'matching-wire-delivery' };
  await assert.rejects(run('cue.invocation.presented'), /memory_source_access_denied/);
  scope = {
    phase: 'presented',
    receipts: [
      {
        ...profile.receipt,
        event: { ...profile.receipt.event, scope: { ownerUserId, threadId, invocationId: 'wrong' } },
      },
    ],
    confirmation,
  };
  await assert.rejects(run('cue.invocation.presented'), /memory_source_access_denied/);
  assert.equal(db.prepare('SELECT COUNT(*) FROM memory_cue_events').pluck().get(), 0);
  scope = { phase: 'presented', receipts: output.deliveryReceipts, confirmation };
  await assert.rejects(run('cue.invocation.presented', AbortSignal.abort()), { name: 'AbortError' });
  assert.equal(db.prepare('SELECT COUNT(*) FROM memory_cue_events').pluck().get(), 0);
  assert.deepEqual(await run('cue.invocation.presented'), { recorded: true });
  assert.deepEqual(await run('cue.invocation.presented'), { recorded: true });
  const ids = db.prepare('SELECT event_id FROM memory_cue_events ORDER BY rowid').pluck().all();
  assert.deepEqual(
    ids,
    output.deliveryReceipts.map(({ cueId }) => {
      const digest = createHash('sha256')
        .update(['presented', cueId, invocationId, confirmation.generationId, confirmation.evidenceRef].join('\0'))
        .digest('hex')
        .slice(0, 40);
      return `memory-cue-presented-${digest}`;
    }),
  );
  assert.deepEqual(
    contexts,
    [0, 1].map(() => ({
      opportunityIds: output.admittedOpportunityIds,
      generationId: confirmation.generationId,
    })),
  );
  const openingReceipt = {
    scope: { ownerUserId, threadId, invocationId },
    consumerCatId,
    sourceRevision: 'sha256:capsule-v3',
    requestGenerationId: 'generation-f299',
    observedAt: now + 9,
  };
  scope = { phase: 'presented', origin: 'profile_opening', receipt: { ...openingReceipt, consumerCatId: 'other-cat' } };
  await assert.rejects(run('cue.invocation.presented'), /memory_source_access_denied/);
  scope = { phase: 'presented', origin: 'profile_opening', receipt: openingReceipt };
  assert.deepEqual(await run('cue.invocation.presented'), { recorded: true });
  assert.deepEqual(await run('cue.invocation.presented'), { recorded: true });
  const nativeHash = createHash('sha256')
    .update(
      JSON.stringify([
        openingReceipt.scope,
        consumerCatId,
        openingReceipt.requestGenerationId,
        openingReceipt.sourceRevision,
      ]),
    )
    .digest('hex');
  const nativeId = `native-profile-${nativeHash}`;
  assert.deepEqual(
    db
      .prepare(`
    SELECT event_id, idempotency_key, cue_id, opportunity_id, catalog_version, resolver_version,
      source_anchor, source_revision, occurred_at FROM memory_cue_events WHERE event_id = ?
  `)
      .get(nativeId),
    {
      event_id: nativeId,
      idempotency_key: nativeId,
      cue_id: nativeId,
      opportunity_id: 'native-profile-generation-f299',
      catalog_version: RECALL_OPPORTUNITY_CATALOG_VERSION,
      resolver_version: 3,
      source_anchor: 'profile:opening-capsule',
      source_revision: openingReceipt.sourceRevision,
      occurred_at: openingReceipt.observedAt,
    },
  );
  assert.equal(contexts.length, 2, 'native Profile observation does not settle a cue context');
});
