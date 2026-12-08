import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  cueDrillResultSchema,
  cueOutcomeResultSchema,
  cueToolDrillCoordinateSchema,
  type MemoryCueToolSourcePort,
  RECALL_OPPORTUNITY_CATALOG_VERSION,
} from '@clowder-ai/plugin-memory-contract/cue';
import Database from 'better-sqlite3';
import { MemoryCueEpisodeStore } from '../src/cue/MemoryCueEpisodeStore.js';
import { createPreparedCueTools } from '../src/operations/cue-tools.js';

test('ordinary confirmed cues accept only the scoped Native handle and application evidence', async (t) => {
  const db = new Database(':memory:');
  db.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  t.after(() => db.close());
  const scope = { ownerUserId: 'owner', threadId: 'thread', invocationId: 'turn' };
  const consumerCatId = 'clerk';
  const episode = new MemoryCueEpisodeStore(db);
  let receivedAt = 100;
  let proof = false;
  let sourceReads = 0;
  let evidenceChecks = 0;
  const ordinary = cueToolDrillCoordinateSchema.parse({
    cueId: 'cue-evidence',
    opportunityId: 'provided-evidence',
    catalogVersion: RECALL_OPPORTUNITY_CATALOG_VERSION,
    resolverFamily: 'project_knowledge',
    resolverVersion: 1,
    family: 'evidence',
    anchor: 'F123',
    revision: 'rev-1',
    scope,
    consumerCatId,
    expiresAt: 110,
  });
  const ownedSeed = cueToolDrillCoordinateSchema.parse({
    ...ordinary,
    cueId: 'cue-owned-seed',
    opportunityId: 'my-seed',
    resolverFamily: 'cat_owned_seed',
    family: 'owned_seed',
    anchor: 'owned-seed:clerk:one',
    expiresAt: 500,
  });
  for (const item of [ordinary, ownedSeed]) {
    episode.append({
      eventId: 'presented-' + item.cueId,
      idempotencyKey: 'presented-' + item.cueId,
      cueId: item.cueId,
      opportunityId: item.opportunityId,
      scope,
      consumerCatId,
      resolverFamily: item.resolverFamily,
      sourceAnchor: item.anchor,
      sourceRevision: item.revision,
      resolverVersion: item.resolverVersion,
      catalogVersion: item.catalogVersion,
      axis: 'consumption',
      consumptionOutcome: 'presented',
      occurredAt: 1,
    });
  }
  const native: MemoryCueToolSourcePort = {
    requestReceivedAt: () => receivedAt,
    issuePreparedHandle: () => assert.fail('ordinary cue operation cannot issue a preparation handle'),
    verifyCueHandle({ handle, kind }) {
      assert.equal(kind, 'presented');
      if (handle === 'wrong-thread') return { ok: false, reason: 'scope_mismatch' };
      const coordinate = handle === 'ordinary' ? ordinary : ownedSeed;
      return receivedAt >= coordinate.expiresAt
        ? { ok: false, reason: 'expired', coordinate }
        : { ok: true, coordinate };
    },
    async readCueSource({ coordinate, window }) {
      sourceReads++;
      return coordinate.family === 'evidence'
        ? { status: 'ok', payload: { window } }
        : {
            status: 'ok',
            payload: {
              seedId: 'one',
              claim: 'synthetic private hypothesis',
              sourceKind: 'originated',
              sourceRunId: 'dream',
              sourceRevision: coordinate.revision,
              authority: 'producing_cat_private_hypothesis',
              allowedUse: 'present_loop_private_intent_or_silence',
            },
          };
    },
    async hasCueApplicationEvidence({ coordinate, evidence }) {
      evidenceChecks++;
      assert.equal(coordinate.cueId, ownedSeed.cueId);
      assert.deepEqual(evidence, { kind: 'owned_seed_intent', seedId: 'one' });
      return proof;
    },
  };
  const source = {
    async caller() {
      return {
        viewer: { type: 'cat' as const, catId: consumerCatId },
        userId: scope.ownerUserId,
        threadId: scope.threadId,
        invocationId: scope.invocationId,
      };
    },
    async assertCurrent() {},
  };
  const tools = await createPreparedCueTools({ db, runWrite: async (work) => work() }, source, { native });
  assert.deepEqual(await tools.dispatch({ operation: 'cue.prepare', input: { activity: 'html', query: 'task' } }), {
    status: 'not_available',
    delivery: 'unknown',
    pointers: [],
  });
  const drill = (handle: string) =>
    tools
      .dispatch({
        operation: 'cue.drill',
        input: { handle, requestId: 'read', ...(handle === 'ordinary' ? { window: { offset: 4 } } : {}) },
      })
      .then(cueDrillResultSchema.parse);
  const apply = (handle: string) =>
    tools
      .dispatch({
        operation: 'cue.outcome',
        input: { handle, requestId: 'done', outcome: 'applied' },
      })
      .then(cueOutcomeResultSchema.parse);
  assert.deepEqual(await drill('wrong-thread'), { status: 404, error: 'not_available' });
  assert.equal(sourceReads, 0);
  assert.deepEqual(await drill('ordinary'), {
    status: 'ok',
    payload: { window: { offset: 4 } },
    source: { family: 'evidence', revision: 'rev-1' },
  });
  receivedAt = 200;
  const late = await apply('ordinary');
  assert.equal(late.status, 'recorded');
  assert.ok('settlement' in late);
  assert.equal(late.settlement, 'late_after_drill');
  assert.equal(sourceReads, 2);
  assert.equal((await apply('ordinary')).status, 'recorded');
  assert.equal(sourceReads, 2, 'an exact ordinary retry reuses the immutable consumption witness');

  assert.deepEqual(await apply('owned'), { status: 409, error: 'application_evidence_required' });
  assert.equal(evidenceChecks, 0);
  assert.equal((await drill('owned')).status, 'ok');
  assert.deepEqual(await apply('owned'), { status: 409, error: 'application_evidence_required' });
  proof = true;
  assert.equal((await apply('owned')).status, 'recorded');
  assert.equal(evidenceChecks, 2);
  assert.equal(
    db.prepare("SELECT COUNT(*) FROM memory_cue_events WHERE consumption_outcome='applied'").pluck().get(),
    2,
  );
});
