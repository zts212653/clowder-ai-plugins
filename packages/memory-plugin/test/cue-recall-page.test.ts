import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import Database from 'better-sqlite3';
import { cueRecallPageResponseSchema, cueRecallPageStatsResponseSchema, cueRecallThreadEventsResponseSchema, type CueInvocationAdmission, type MemoryRecallPageSourcePort } from '@clowder-ai/plugin-memory-contract/cue';
import type { MemoryHostPorts } from '../src/host-port.js';
import { dispatchCueRecallPage, dispatchCueRecallPageStats, dispatchCueRecallThreadEvents } from '../src/operations/cue-recall-page.js';
import { MemoryCueEpisodeStore } from '../src/cue/MemoryCueEpisodeStore.js';

test('owner cue recall page joins legacy ledgers, preserves cursor ties and keeps reply text outside the contract', async (t) => {
  const db = new Database(':memory:');
  db.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  t.after(() => db.close());
  db.exec(`
    INSERT INTO evidence_docs (anchor,kind,status,title,updated_at)
      VALUES ('decision-sample','decision','active','Decision title','2026-12-01');
    INSERT INTO recall_events (recall_id,cat_id,invocation_id,tool_name,query,thread_id,candidates_json,consumed_json,
      result_count,timestamp,source,inspected)
      VALUES ('old-search','reviewer','search-turn','search_evidence','sample','visible','[{"anchor":"decision-sample"}]',
        '[{"anchor":"decision-sample"}]',1,700,'pull',1),
        ('foreign-row','reviewer','foreign-turn','search_evidence','protected','foreign','[]','[]',0,800,'pull',0),
        ('shared-row','reviewer','shared-turn','search_evidence','shared','default','[]','[]',0,800,'pull',0);
  `);
  const store = new MemoryCueEpisodeStore(db);
  for (const [user, invocationId, time] of [['owner', 'cue-turn', 900], ['other', 'foreign', 950]] as const) {
    store.append({
      cueId: 'cue-' + user, eventId: 'event-' + user, idempotencyKey: 'presentation-' + user,
      opportunityId: 'opportunity', scope: { ownerUserId: user, threadId: 'visible', invocationId },
      consumerCatId: 'reviewer', resolverFamily: 'taste', sourceAnchor: 'taste:revision', sourceRevision: 'one',
      catalogVersion: 9, resolverVersion: 1, axis: 'consumption', consumptionOutcome: 'presented', occurredAt: time,
    });
  }
  for (const user of ['owner', 'other']) {
    store.append({
      cueId: 'shared-cue-' + user, eventId: 'shared-event-' + user, idempotencyKey: 'shared-presentation-' + user,
      opportunityId: 'opportunity', scope: { ownerUserId: user, threadId: 'default', invocationId: 'shared-turn-' + user },
      consumerCatId: 'reviewer', resolverFamily: 'cat_owned_seed', sourceAnchor: 'owned-seed:' + user, sourceRevision: 'one',
      catalogVersion: 9, resolverVersion: 1, axis: 'consumption', consumptionOutcome: 'presented', occurredAt: 950,
    });
  }
  let userId = 'owner';
  let isAdmitted = true;
  let metadataUnavailable = false;
  let threadReads = 0;
  let metadataReads = 0;
  const source = {
    async caller() { return { userId, viewer: { type: 'user' as const }, threadId: '', invocationId: 'owner-page' }; },
    async assertCurrent() {},
    async admitCueInvocation({ invocationId }: { invocationId: string }): Promise<CueInvocationAdmission> {
      return isAdmitted && invocationId === 'cue-turn' ? { status: 200, consumerCatIds: ['reviewer'] } :
        { status: 403, error: 'Forbidden' };
    },
  } as MemoryHostPorts['memorySource'];
  const host: MemoryRecallPageSourcePort = {
    async listRecallThreads() { threadReads++; return [{ id: 'visible', title: 'Current thread' }]; },
    async readRecallThread() { return null; },
    async readRecallCueMetadata() { assert.fail('Taste metadata belongs to the Worker'); },
    async admitRecallThreadEvents({ threadId }) {
      return threadId === 'default' || (threadId === 'visible' && userId === 'owner') ? { includeMatter: false } : null;
    },
    async readRecallReplies(read) {
      assert.deepEqual(read, { threadId: 'visible', limit: 500 });
      return [
        { id: 'reply', catId: 'reviewer', timestamp: 901, extra: { stream: { invocationId: 'provider', turnInvocationId: 'cue-turn' } } },
        { id: 'explicit', catId: 'reviewer', timestamp: 902, extra: { isExplicitPost: true, stream: { invocationId: 'excluded' } } },
      ];
    },
  };
  const readOwnerCue: Parameters<typeof dispatchCueRecallPage>[6] = async (threadId, coordinate) => {
    metadataReads++;
    assert.deepEqual([threadId, coordinate.resolverFamily, coordinate.sourceAnchor, coordinate.sourceRevision],
      ['visible', 'taste', 'taste:revision', 'one']);
    return metadataUnavailable ? null : { kind: 'taste', title: 'Taste cue', href: null };
  };
  const run = (cursor?: { to: number; at: number; key: string }) =>
    dispatchCueRecallPage(db, source, 'owner', host, undefined, {
      operation: 'cue.recall_page', input: { days: '0', source: 'all', limit: 1, cursor },
    }, readOwnerCue, 1_000).then(cueRecallPageResponseSchema.parse);

  const first = await run();
  assert.ok('records' in first && first.next);
  assert.equal(first.readStatus, 'ready');
  assert.deepEqual(first.records.map((row) => [row.threadTitle, row.event.cueId, row.event.results[0]?.title]),
    [['Current thread', 'cue-owner', 'Taste cue']]);
  assert.deepEqual(first.replies, [{
    threadId: 'visible', messageId: 'reply', catId: 'reviewer', invocationId: 'cue-turn', parentInvocationId: 'provider', timestamp: 901,
  }]);
  assert.deepEqual(first.replyCursors, { visible: null });
  const second = await run(first.next);
  assert.ok('records' in second);
  assert.equal(second.next, null);
  assert.deepEqual(second.records.map((row) => [row.event.id, row.event.resultStatus, row.event.results[0]]), [
    ['old-search', 'counted', { anchor: 'decision-sample', title: 'Decision title',
      titleStatus: undefined, sourceType: 'decision', href: '/memory/search?q=decision-sample', consumed: true }],
  ]);

  metadataUnavailable = true;
  const partial = await run();
  assert.ok('readStatus' in partial && partial.readStatus === 'partial');
  isAdmitted = false;
  const deniedCue = await run();
  assert.ok('readStatus' in deniedCue && deniedCue.readStatus === 'partial');
  assert.equal(deniedCue.records.length, 0);
  assert.equal(metadataReads, 2);
  userId = 'other';
  assert.deepEqual(await run(), { status: 403, error: 'Owner required' });
  assert.equal(threadReads, 4);
  const threadEvents = (threadId: string) => dispatchCueRecallThreadEvents(db, source, host, undefined, {
    operation: 'cue.recall_thread_events', input: { threadId, limit: 500 },
  }, () => readOwnerCue).then(cueRecallThreadEventsResponseSchema.parse);
  assert.deepEqual(await threadEvents('visible'), { status: 403, error: 'Forbidden' });
  const shared = await threadEvents('default');
  assert.ok('events' in shared);
  assert.deepEqual(shared.events.map(({ id }) => id), ['shared-row']);
  assert.deepEqual(shared.cueInvocationIds, ['shared-turn-other']);
  assert.deepEqual(shared.sourceViews.map(({ cueId }) => cueId), ['shared-cue-other']);
  userId = 'owner';
  assert.deepEqual(await threadEvents('foreign'), { status: 403, error: 'Forbidden' });
  metadataUnavailable = false;
  const legacy = await threadEvents('visible');
  assert.ok('events' in legacy);
  assert.deepEqual(legacy.cueInvocationIds, ['cue-turn']);
  assert.deepEqual(legacy.events.map((event) => [event.id, event.resultStatus, event.results[0]?.title]),
    [['old-search', 'counted', 'Decision title']]);
  assert.deepEqual(legacy.sourceViews.map((view) => [view.anchor, view.invocationId, view.title]),
    [['decision-sample', undefined, 'Decision title'], ['taste:revision', 'cue-turn', 'Taste cue']]);
  userId = 'other';
  const stats = () => dispatchCueRecallPageStats(db, source, 'owner', host, {
    operation: 'cue.recall_page_stats', input: { days: '7' },
  }, () => 604_800_500).then(cueRecallPageStatsResponseSchema.parse);
  assert.deepEqual(await stats(), { status: 403, error: 'Owner required' });
  userId = 'owner';
  assert.deepEqual(await stats(), {
    days: 7, from: 500, to: 604_800_500,
    rows: [{ source: 'pull', surface: 'search_evidence', presented: 1, inspected: 1, used: 0 }],
  });
});
