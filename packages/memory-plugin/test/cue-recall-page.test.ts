import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import Database from 'better-sqlite3';
import { cueRecallPageResponseSchema, cueRecallPageStatsResponseSchema, cueRecallThreadEventsResponseSchema, type CueInvocationAdmission, type MemoryRecallPageSourcePort } from '@clowder-ai/plugin-memory-contract/cue';
import type { MemoryHostPorts } from '../src/host-port.js';
import { dispatchCueRecallPage, dispatchCueRecallPageStats, dispatchCueRecallThreadEvents } from '../src/operations/cue-recall-page.js';
import { MemoryCueEpisodeStore } from '../src/cue/MemoryCueEpisodeStore.js';

test('historical thread events retain result semantics, source ACL and exact owner/thread cue discovery', async (t) => {
  const db = new Database(':memory:');
  db.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  t.after(() => db.close());
  db.exec(`INSERT INTO evidence_docs (anchor,kind,status,title,updated_at) VALUES
    ('F102','feature','active','Memory Adapter','2026-10-02'),('doc:plan','plan','active','真实计划','2026-10-02');
    INSERT INTO evidence_docs (anchor,kind,status,title,updated_at,collection_id,world_id)
    VALUES ('LEGACY-1','feature','active','private title must stay private','2026-10-02','private-library','private-world');`);
  const insert = db.prepare(`INSERT INTO recall_events
    (recall_id,cat_id,invocation_id,tool_name,query,mode,scope,candidates_json,consumed_json,
     timestamp,thread_id,result_count,result_status,source,push_surface,presented,inspected,outcome)
    VALUES (@id,'opus',@invocation,@tool,@query,@mode,@scope,@candidates,@consumed,
      @at,@thread,@count,@status,@source,@surface,@presented,@inspected,@outcome)`);
  const records = [
    {
      id: 'r-1',
      query: 'F102',
      candidates: [{ anchor: 'F102', docKind: 'feature' }],
      count: 1,
      status: 'counted',
      source: 'push',
      surface: 'session_bootstrap',
      presented: 1,
      inspected: 1,
      outcome: 'used',
    },
    { id: 'r-thread-results', query: 'thread history', scope: 'threads', count: 8, status: 'counted' },
    { id: 'r-oversized', query: 'oversized search', scope: 'threads', status: 'overflow' },
    { id: 'r-list-recent', query: '', tool: 'list_recent', mode: null, count: 3, status: 'counted' },
    {
      id: 'r-legacy-candidates',
      query: 'legacy candidates only',
      candidates: [{ anchor: 'LEGACY-1', docKind: 'feature' }],
    },
    {
      id: 'r-mixed-consumed',
      query: 'mixed consumed',
      candidates: [
        { anchor: 'anchor-consumed', docKind: 'feature' },
        { anchor: 'anchor-ignored', docKind: 'feedback' },
      ],
      consumed: [{ anchor: 'anchor-consumed', rank: 1, method: 'shell_read' }],
      count: 2,
      status: 'counted',
      presented: 1,
      inspected: 1,
      outcome: 'used',
    },
    { id: 'r-system', query: 'private-system-query', thread: 'thread-system', count: 1, status: 'counted' },
    { id: 'r-indexed', query: 'indexed-system-query', thread: 'thread-indexed-system', count: 1, status: 'counted' },
  ];
  for (const [index, row] of records.entries())
    insert.run({
      tool: 'search_evidence',
      mode: 'hybrid',
      scope: 'docs',
      count: null,
      status: null,
      source: 'pull',
      surface: null,
      presented: 0,
      inspected: 0,
      outcome: null,
      thread: 'thread-owned',
      ...row,
      invocation: `inv-${index + 1}`,
      at: 1000 + index,
      candidates: JSON.stringify(row.candidates ?? []),
      consumed: JSON.stringify(row.consumed ?? []),
    });
  const cues = new MemoryCueEpisodeStore(db);
  for (const [id, ownerUserId, threadId] of [
    ['mine', 'user-owner', 'thread-owned'],
    ['another-owner', 'user-other', 'thread-owned'],
    ['another-thread', 'user-owner', 'thread-other'],
  ])
    cues.append({
      eventId: id,
      idempotencyKey: id,
      cueId: id,
      opportunityId: id,
      scope: { ownerUserId, threadId, invocationId: id },
      consumerCatId: 'opus',
      resolverFamily: 'taste',
      sourceAnchor: 'taste-source',
      sourceRevision: 'r1',
      axis: 'consumption',
      consumptionOutcome: 'presented',
      catalogVersion: 1,
      resolverVersion: 1,
      occurredAt: 100,
    });
  const [matter] = cues.appendMatterRead({
    scope: { ownerUserId: 'user-owner', threadId: 'thread-owned', invocationId: 'mine' },
    consumerCatId: 'opus',
    details: { matterId: 'private-matter', pageRevision: 1, entries: [{ entryId: 'entry', sourceRevision: 'source' }] },
  });
  assert.ok(matter);
  const caller = {
    userId: 'user-owner',
    viewer: { type: 'user' },
    threadId: 'thread-owned',
    invocationId: 'HTTP-thread-events',
  } as const;
  let includeMatter = false;
  let matterReads = 0;
  const host: MemoryRecallPageSourcePort = {
    async admitRecallThreadEvents({ threadId }) {
      return ['thread-owned', 'thread-indexed-system', 'default'].includes(threadId) ? { includeMatter } : null;
    },
    async listRecallThreads() {
      return [];
    },
    async readRecallThread({ threadId }) {
      return threadId === 'thread-owned' ? { title: '当前对话标题' } : null;
    },
    async readRecallReplies() {
      return [];
    },
    async readRecallCueMetadata(input) {
      matterReads++;
      assert.equal(input.cueId, matter.cueId);
      return { kind: 'matter', title: 'Private matter title', href: '/memory/matters/private-matter' };
    },
  };
  const dispatch = (threadId: string) =>
    dispatchCueRecallThreadEvents(
      db,
      { caller: async () => caller, assertCurrent: async () => {} },
      host,
      undefined,
      { operation: 'cue.recall_thread_events', input: { threadId, limit: 100 } },
      () => async () => ({ kind: 'taste', title: 'Taste cue', href: null }),
    ).then(cueRecallThreadEventsResponseSchema.parse);
  const read = async (thread = 'thread-owned') => {
    const result = await dispatch(thread);
    assert.ok('events' in result);
    return result;
  };
  const listing = await read();
  assert.equal(listing.events.length, 6);
  assert.deepEqual(listing.cueInvocationIds, ['mine']);
  assert.equal(matterReads, 0);
  assert.equal(JSON.stringify(listing).includes('Private matter title'), false);
  const doc = listing.events.find(({ id }) => id === 'r-1');
  assert.ok(doc);
  assert.deepEqual(
    [doc.toolName, doc.catId, doc.invocationId, doc.consumedCount],
    ['search_evidence', 'opus', 'inv-1', 0],
  );
  assert.deepEqual(
    [doc.resultCount, doc.resultStatus, doc.source, doc.pushSurface, doc.presented, doc.inspected, doc.outcome],
    [1, 'counted', 'push', 'session_bootstrap', true, true, 'used'],
  );
  assert.deepEqual(doc.results[0], {
    anchor: 'F102',
    title: 'Memory Adapter',
    titleStatus: undefined,
    href: '/memory/search?q=F102',
    sourceType: 'feature',
    consumed: false,
  });
  const navigation = listing.events.find(({ id }) => id === 'r-list-recent');
  assert.ok(navigation);
  assert.deepEqual(
    [navigation.query, navigation.toolName, navigation.scope, navigation.resultCount, navigation.resultStatus],
    ['', 'list_recent', 'docs', 3, 'counted'],
  );
  const count = listing.events.find(({ id }) => id === 'r-thread-results');
  assert.ok(count);
  assert.deepEqual([count.resultCount, count.resultStatus, count.results], [8, 'counted', []]);
  const overflow = listing.events.find(({ id }) => id === 'r-oversized');
  assert.ok(overflow);
  assert.equal('resultCount' in overflow, false);
  assert.deepEqual([overflow.resultStatus, overflow.results], ['overflow', []]);
  const legacy = listing.events.find(({ id }) => id === 'r-legacy-candidates');
  assert.ok(legacy);
  assert.equal(legacy.resultStatus, 'legacy_unknown');
  assert.equal('resultCount' in legacy, false);
  assert.deepEqual(legacy.results, [
    { title: '', titleStatus: undefined, href: null, anchor: 'LEGACY-1', sourceType: 'feature', consumed: false },
  ]);
  const mixed = listing.events.find(({ id }) => id === 'r-mixed-consumed');
  assert.ok(mixed);
  assert.equal(mixed.consumedCount, 1);
  assert.deepEqual(
    mixed.results.map(({ anchor, consumed }) => [anchor, consumed]),
    [
      ['anchor-consumed', true],
      ['anchor-ignored', false],
    ],
  );
  const changeCandidates = db.prepare('UPDATE recall_events SET candidates_json=? WHERE recall_id=?');
  changeCandidates.run(JSON.stringify([{ anchor: 'doc:plan', docKind: 'plan' }]), 'r-thread-results');
  assert.deepEqual((await read()).events.find(({ id }) => id === 'r-thread-results')?.results[0], {
    title: '真实计划',
    titleStatus: undefined,
    href: '/memory/search?q=doc%3Aplan',
    sourceType: 'plan',
    anchor: 'doc:plan',
    consumed: false,
  });
  changeCandidates.run(
    JSON.stringify([
      { anchor: 'thread-thread-owned', docKind: 'phase' },
      { anchor: 'thread-thread-other', docKind: 'phase' },
    ]),
    'r-thread-results',
  );
  const threads = await read();
  assert.deepEqual(
    threads.sourceViews.find(({ anchor }) => anchor === 'thread-thread-owned'),
    {
      anchor: 'thread-thread-owned',
      kind: 'thread',
      title: '当前对话标题',
      href: '/thread/thread-owned',
    },
  );
  const inaccessible = threads.sourceViews.find(({ anchor }) => anchor === 'thread-thread-other');
  assert.ok(inaccessible && inaccessible.title === undefined);
  assert.equal(inaccessible.href, null);
  assert.deepEqual(
    threads.events
      .find(({ id }) => id === 'r-thread-results')
      ?.results.map(({ title, sourceType, href }) => [title, sourceType, href]),
    [
      ['当前对话标题', 'thread', '/thread/thread-owned'],
      ['', 'thread', null],
    ],
  );
  assert.deepEqual(await dispatch('thread-system'), { status: 403, error: 'Forbidden' });
  assert.deepEqual(
    (await read('thread-indexed-system')).events.map(({ query }) => query),
    ['indexed-system-query'],
  );
  assert.deepEqual((await read('default')).events, []);
  includeMatter = true;
  const admitted = await read();
  assert.deepEqual(admitted.cueInvocationIds, ['mine']);
  assert.equal(matterReads, 1);
  assert.ok(admitted.sourceViews.some(({ title }) => title === 'Private matter title'));
});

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

test('Recall preserves owner-scoped windows, ties, missing rows and reply continuation coordinates', async (t) => {
  const db = new Database(':memory:');
  db.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  t.after(() => db.close());
  const day = 86_400_000;
  const now = 30 * day;
  const add = db.prepare(`INSERT INTO recall_events
    (recall_id, cat_id, invocation_id, tool_name, query, thread_id, candidates_json,
     consumed_json, result_count, timestamp, source, inspected)
    VALUES (?, ?, ?, 'search_evidence', 'fixture', ?, ?, '[]', 0, ?, ?, ?)`);
  const recall = (id: string, at = now - 100, kind: 'pull' | 'push' = 'pull', thread = 'owned', candidates = '[]') =>
    add.run(
      id,
      kind === 'pull' ? 'reviewer' : 'contributor',
      `inv-${id}`,
      thread,
      candidates,
      at,
      kind,
      id === 'b' ? 1 : 0,
    );
  for (const id of ['a', 'b', 'c']) recall(id);
  recall('old', now - 10 * day);
  recall('future', now + 1);
  recall('push', now - 200, 'push');
  recall('foreign', now - 50, 'pull', 'foreign');
  recall('deleted', now - 50, 'pull', 'deleted');
  const source: MemoryHostPorts['memorySource'] = {
    async caller() {
      return { userId: 'owner', viewer: { type: 'user' as const }, threadId: 'owned', invocationId: 'page' };
    },
    async assertCurrent() {},
    async admitCueInvocation() {
      return { status: 403, error: 'Forbidden' };
    },
    async canReadThread() {
      assert.fail('Unexpected Matter thread lookup');
    },
    async readMessage() {
      assert.fail('Unexpected Matter message read');
    },
    async currentTrigger() {
      assert.fail('Unexpected Matter trigger lookup');
    },
   };
  let repliesAvailable = true;
  const host: MemoryRecallPageSourcePort = {
    async listRecallThreads() {
      return [{ id: 'owned', title: 'Owned thread' }];
    },
    async readRecallThread() {
      return null;
    },
    async readRecallCueMetadata() {
      assert.fail('Synthetic recall rows do not use cue metadata');
    },
    async readRecallReplies(input) {
      assert.deepEqual(input, { threadId: 'owned', limit: 500 });
      if (!repliesAvailable) throw new Error('Reply projection unavailable');
      return [
        {
          id: 'oldest',
          timelineOrderAt: 1000,
          timestamp: 2000,
          catId: 'reviewer',
          extra: { stream: { invocationId: 'parent', turnInvocationId: 'turn' } },
        },
        {
          id: 'explicit-post',
          timestamp: 2100,
          catId: 'reviewer',
          extra: { isExplicitPost: true, stream: { invocationId: 'excluded' } },
        },
        ...Array.from({ length: 498 }, (_, index) => ({ id: `message-${index}`, timestamp: 2200 + index })),
      ];
    },
  };
  const run = async (input: Record<string, unknown> = {}, at = now) => {
    const result = cueRecallPageResponseSchema.parse(
      await dispatchCueRecallPage(
        db,
        source,
        'owner',
        host,
        undefined,
        {
          operation: 'cue.recall_page',
          input: { days: '7', source: 'all', limit: 100, ...input },
        },
        async () => null,
        at,
      ),
    );
    assert.ok('records' in result);
    return result;
  };
  const ids = (page: Awaited<ReturnType<typeof run>>) => page.records.map(({ event }) => event.id);
  const current = await run();
  assert.deepEqual(ids(current), ['c', 'b', 'a', 'push']);
  assert.equal(current.readStatus, 'ready');
  assert.deepEqual(ids(await run({ days: '14', source: 'pull' })), ['c', 'b', 'a', 'old']);
  assert.deepEqual(ids(await run({ source: 'push', catId: 'contributor' })), ['push']);
  assert.deepEqual(ids(await run({ threadId: 'foreign' })), []);
  assert.deepEqual(current.replies, [
    {
      threadId: 'owned',
      messageId: 'oldest',
      catId: 'reviewer',
      invocationId: 'turn',
      parentInvocationId: 'parent',
      timestamp: 2000,
    },
  ]);
  assert.deepEqual(current.replyCursors, { owned: { timestamp: 1000, messageId: 'oldest' } });
  const first = await run({ limit: 1, source: 'pull' });
  assert.deepEqual(ids(first), ['c']);
  assert.ok(first.next);
  const second = await run({ limit: 1, source: 'pull', cursor: first.next }, now + 10);
  assert.deepEqual(ids(second), ['b']);
  assert.equal(second.to, first.to);
  assert.ok(second.next);
  const third = await run({ limit: 1, source: 'pull', cursor: second.next }, now + 10);
  assert.deepEqual(ids(third), ['a']);
  assert.equal(third.next, null);

  const stats = (days: '7' | '14') =>
    dispatchCueRecallPageStats(
      db,
      source,
      'owner',
      host,
      {
        operation: 'cue.recall_page_stats',
        input: { days },
      },
      () => now,
    ).then(cueRecallPageStatsResponseSchema.parse);
  const week = await stats('7');
  assert.ok('rows' in week);
  assert.deepEqual(week.rows, [
    { source: 'push', surface: 'search_evidence', presented: 1, inspected: 0, used: 0 },
    { source: 'pull', surface: 'search_evidence', presented: 3, inspected: 1, used: 0 },
  ]);
  const fortnight = await stats('14');
  assert.ok('rows' in fortnight);
  assert.equal(fortnight.rows.find(({ source }) => source === 'pull')?.presented, 4);
  repliesAvailable = false;
  const partialWithRows = await run();
  assert.equal(partialWithRows.readStatus, 'partial');
  assert.deepEqual(ids(partialWithRows), ['c', 'b', 'a', 'push']);
  recall('malformed', now - 1, 'pull', 'owned', '{}');
  const partialWithoutRows = await run({ limit: 1 });
  assert.equal(partialWithoutRows.readStatus, 'partial');
  assert.deepEqual(ids(partialWithoutRows), []);
  const empty = await run({ threadId: 'missing' });
  assert.equal(empty.readStatus, 'ready');
  assert.deepEqual(ids(empty), []);
});
