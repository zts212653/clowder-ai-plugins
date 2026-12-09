import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { cueSourceSummaryInputSchema, cueSourceSummaryResultSchema } from '@clowder-ai/plugin-memory-contract/cue';
import Database from 'better-sqlite3';
import { MemoryCueEpisodeStore } from '../src/cue/MemoryCueEpisodeStore.js';
import { MatterMemoryService } from '../src/matters/MatterMemoryService.js';
import { addMatterSummaries } from '../src/matters/matter-schema.js';
import { dispatchCueSourceSummary } from '../src/operations/cue-read.js';
import type { MatterCallAuthority } from '../src/operations/matter.js';

function fixture(t: TestContext) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  addMatterSummaries(db);
  const ledger = new MemoryCueEpisodeStore(db);
  const scope = { ownerUserId: 'owner', threadId: 'thread', invocationId: 'invocation' };
  const control = {
    privateOwnerAccess: true,
    viewer: { type: 'user' } as MatterCallAuthority['viewer'],
    matterUnavailable: false,
    guardReads: 0,
  };
  const matter = new MatterMemoryService({
    db,
    async runWrite(operation) {
      return operation();
    },
    async assertCurrent() {},
    appendMatterRead() {},
    async canReadThread() {
      return true;
    },
    async currentTrigger() {
      return { status: 'ordinary' };
    },
    async readMessage() {
      control.guardReads++;
      if (control.matterUnavailable) throw new Error('Source unavailable');
      return null;
    },
  });
  const source = {
    async caller() {
      return {
        userId: scope.ownerUserId,
        viewer: control.viewer,
        privateOwnerAccess: control.privateOwnerAccess,
        threadId: scope.threadId,
        invocationId: scope.invocationId,
      };
    },
    async assertCurrent() {},
  };
  return {
    db,
    ledger,
    scope,
    control,
    run: async (resolverFamily: string, sourceAnchor: string) =>
      cueSourceSummaryResultSchema.parse(
        await dispatchCueSourceSummary(db, source, matter, {
          operation: 'cue.source_summary',
          input: { resolverFamily, sourceAnchor },
        }),
      ),
  };
}

test('source summary uses only the owner, family and trimmed anchor, keeping terminal outcome precedence', async (t) => {
  const { ledger, scope, run } = fixture(t);
  const anchor = 'taste:example';
  const counts = { presented: 0, drilled: 0, applied: 0, dismissed: 0 };
  assert.deepEqual(await run('taste', anchor), { resolverFamily: 'taste', sourceAnchor: anchor, counts, latest: null });
  assert.equal(
    cueSourceSummaryInputSchema.safeParse({ resolverFamily: 'taste', sourceAnchor: ' '.repeat(500) + 'a' }).success,
    false,
  );
  assert.equal(cueSourceSummaryInputSchema.safeParse({ resolverFamily: 'taste', sourceAnchor: ' ' }).success, false);

  for (const [at, cueId, consumptionOutcome] of [
    [1, 'older', 'presented'],
    [2, 'older', 'applied'],
    [3, 'latest', 'presented'],
    [4, 'latest', 'dismissed'],
    [5, 'latest', 'drilled'],
    [6, 'foreign', 'presented'],
    [7, 'other-family', 'presented'],
    [8, 'other-anchor', 'presented'],
  ] as const) {
    ledger.append({
      eventId: 'event-' + at,
      idempotencyKey: 'key-' + at,
      cueId,
      opportunityId: 'signal-' + cueId,
      scope:
        cueId === 'foreign'
          ? { ...scope, ownerUserId: 'foreign-owner', threadId: 'private-thread' }
          : cueId === 'latest'
            ? { ...scope, invocationId: 'new-invocation' }
            : scope,
      consumerCatId: 'cat',
      resolverFamily: cueId === 'other-family' ? 'profile' : 'taste',
      sourceAnchor: cueId === 'other-anchor' ? 'taste:other' : anchor,
      sourceRevision: 'original-revision',
      axis: 'consumption',
      consumptionOutcome,
      catalogVersion: 1,
      resolverVersion: 1,
      occurredAt: at,
    });
  }
  assert.deepEqual(await run('taste', ' ' + anchor + ' '), {
    resolverFamily: 'taste',
    sourceAnchor: anchor,
    counts: { presented: 2, drilled: 1, applied: 1, dismissed: 1 },
    latest: { threadId: 'thread', invocationId: 'new-invocation', presentedAt: 3, outcome: 'dismissed' },
  });
  ledger.append({
    eventId: 'invalidated-event',
    idempotencyKey: 'invalidated-event',
    cueId: 'latest',
    opportunityId: 'signal-latest',
    scope: { ...scope, invocationId: 'new-invocation' },
    consumerCatId: 'cat',
    resolverFamily: 'taste',
    sourceAnchor: anchor,
    sourceRevision: 'original-revision',
    axis: 'invalidation',
    invalidationReason: 'source_corrected',
    catalogVersion: 1,
    resolverVersion: 1,
    occurredAt: 9,
  });
  assert.deepEqual(await run('taste', anchor), {
    resolverFamily: 'taste',
    sourceAnchor: anchor,
    counts: { presented: 2, drilled: 1, applied: 1, dismissed: 1 },
    latest: { threadId: 'thread', invocationId: 'new-invocation', presentedAt: 3, outcome: 'invalidated' },
  });
});

test('source summary checks the private owner and projects the live Matter source before opening ledger counts', async (t) => {
  const { db, ledger, scope, control, run } = fixture(t);
  const insert = db.prepare(`
    INSERT INTO memory_matters(matter_id, owner_user_id, title, description, revision, status, created_at, updated_at, access_guards_json)
    VALUES (?, ?, 'Private title', 'Private body', 1, 'active', 1, 1, ?)
  `);
  insert.run('public-matter', 'owner', null);
  insert.run('foreign-matter', 'other-owner', null);
  insert.run('guarded-matter', 'owner', JSON.stringify([{ threadId: 'guard-thread', messageId: 'guard-message' }]));
  for (const matterId of ['public-matter', 'foreign-matter', 'guarded-matter']) {
    ledger.appendMatterRead({
      scope,
      consumerCatId: 'cat',
      details: { matterId, pageRevision: 1, entries: [{ entryId: 'entry', entryRevision: 'read-revision' }] },
    });
  }

  control.privateOwnerAccess = false;
  assert.deepEqual(await run('matter', 'matter:public-matter'), { status: 403, error: 'Owner required' });
  control.privateOwnerAccess = true;
  control.viewer = { type: 'cat', catId: 'cat' };
  assert.deepEqual(await run('matter', 'matter:public-matter'), { status: 403, error: 'Owner required' });
  control.viewer = { type: 'user' };

  const visible = await run('matter', 'matter:public-matter');
  assert.ok('counts' in visible);
  assert.deepEqual(visible.counts, { presented: 1, drilled: 1, applied: 0, dismissed: 0 });
  assert.equal(visible.latest?.outcome, 'drilled');
  assert.equal(JSON.stringify(visible).includes('Private'), false);
  const missing = { status: 404, error: 'not_available' };
  assert.deepEqual(await run('matter', 'matter:foreign-matter'), missing);
  assert.deepEqual(await run('matter', ' matter:public-matter'), missing);
  assert.deepEqual(await run('matter', 'matter:public-matter '), missing);
  assert.deepEqual(await run('matter', 'matter:' + 'a'.repeat(201)), missing);
  assert.equal(control.guardReads, 0);
  assert.deepEqual(await run('matter', 'matter:guarded-matter'), missing);
  assert.equal(control.guardReads, 1);
  control.matterUnavailable = true;
  assert.deepEqual(await run('matter', 'matter:guarded-matter'), { status: 503, error: 'Cue source unavailable' });
});
