import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { type MemoryEventPageSourcePort, eventPageResultSchemas } from '@clowder-ai/plugin-memory-contract/proposals';
import Database from 'better-sqlite3';
import { EventMemoryStore, eventMemoryRevision } from '../src/events/EventMemoryStore.js';
import { createEventCorrectionDispatcher } from '../src/operations/event-correction-proposals.js';
import { createEventPageDispatcher } from '../src/operations/event-page.js';
import type { MatterCallAuthority } from '../src/operations/matter.js';

const owner = 'owner';
const event = (messageId: string, timestamp: number, summary = 'notes') => ({
  type: 'scaffold',
  trigger: 'human_brake' as const,
  cat: 'reviewer',
  threadId: 'thread-fixture',
  messageId,
  timestamp,
  summary,
  cognitiveTransition: null,
  relatedHarness: ['one', 'two', 'three', 'four', 'five'],
  confidence: 'high' as const,
});

async function fixture(t: TestContext) {
  const db = new Database(':memory:');
  db.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  const events = new EventMemoryStore(':memory:', (path) => new Database(path));
  await events.initialize();
  t.after(() => {
    events.close();
    db.close();
  });
  return { db, events, runWrite: async <T>(work: () => T | Promise<T>) => work() };
}

test('event view keeps the bounded list, exact continuation bytes, correction counts and owner-only source coordinates', async (t) => {
  const storage = await fixture(t);
  const huge = storage.events.markEvent(event('huge', 10_001, '共🙂\\'.repeat(30_000)), owner).event;
  assert.ok(huge);
  const revision = eventMemoryRevision(huge);
  for (let index = 0; index < 251; index++) storage.events.markEvent(event('recent-' + index, index), owner);
  const foreign = storage.events.markEvent(event('foreign', 10_002), 'other').event;
  assert.ok(foreign);
  let sourceRequests = 0;
  let revoked = false;
  const requestedWindows: string[][] = [];
  const native: MemoryEventPageSourcePort = {
    async countCorrections({ eventIds }) {
      requestedWindows.push(eventIds);
      return eventIds.includes(huge.eventId) ? [{ eventId: huge.eventId, count: 102 }] : [];
    },
    async listCorrections({ eventId }) {
      return eventId === huge.eventId
        ? [
            {
              proposalId: 'proposal-fixture',
              status: 'approving',
              expectedRevision: revision,
              reason: 'unsupported_by_source',
              suggestedPatch: { summary: 'corrected' },
              sourceCatId: 'reviewer',
              sourceThreadId: huge.threadId,
              source: { threadId: huge.threadId, messageId: huge.messageId },
              createdAt: 200,
            },
          ]
        : [];
    },
    async readSource(coordinate) {
      sourceRequests++;
      assert.deepEqual(coordinate, { eventId: huge.eventId, threadId: huge.threadId, messageId: huge.messageId });
      return revoked
        ? { status: 'unavailable', sources: [] }
        : {
            status: 'ready',
            sources: [
              {
                label: 'fixture',
                occurredAt: huge.timestamp,
                speaker: '你',
                canOpen: true,
                threadId: huge.threadId,
                messageId: huge.messageId,
              },
            ],
          };
    },
  };
  const caller = { userId: owner, viewer: { type: 'user' }, threadId: 'default', invocationId: 'browser' } as const;
  const dispatch = await createEventPageDispatcher(
    storage,
    { caller: async () => caller, assertCurrent: async () => {} },
    native,
  );
  const list = (filters = {}) =>
    dispatch({ operation: 'event.view.list', input: { filters } }).then(
      eventPageResultSchemas['event.view.list'].parse,
    );
  const detail = (input: { eventId: string; revision?: string; charOffset?: string }) =>
    dispatch({ operation: 'event.view.detail', input }).then(eventPageResultSchemas['event.view.detail'].parse);
  const source = (eventId: string, revision: string) =>
    dispatch({ operation: 'event.view.source', input: { eventId, revision } }).then(
      eventPageResultSchemas['event.view.source'].parse,
    );

  const preview = await list();
  assert.ok('events' in preview);
  assert.equal(requestedWindows[0]?.length, 50, 'pending counts use the requested owner window, not the probe row');
  assert.deepEqual(preview.meta, { count: 1, limit: 50, offset: 0, hasMore: true, nextOffset: 1 });
  assert.equal(preview.events[0]?.eventId, huge.eventId);
  assert.equal(preview.events[0]?.summaryTruncated, true);
  assert.equal(preview.events[0]?.summary, huge.summary.slice(0, 120));
  assert.deepEqual(preview.events[0]?.relatedHarness, ['one', 'two', 'three', 'four']);
  assert.equal(preview.events[0]?.pendingCorrectionCount, 102);
  assert.deepEqual(preview.events[0]?.drillDown?.args, { eventId: huge.eventId, charOffset: 0, revision });
  assert.ok(!('usageRecorded' in preview));

  const next = await list({ offset: preview.meta.nextOffset, limit: 200 });
  assert.ok('events' in next && next.meta.hasMore);
  assert.ok(JSON.stringify(next).length <= 24_000);
  assert.equal(next.events[0]?.messageId, 'recent-250');
  assert.equal(next.meta.nextOffset, next.events.length + 1);
  assert.equal(requestedWindows[1]?.length, 200);

  const oversized = await detail({ eventId: huge.eventId });
  assert.ok('oversized' in oversized && oversized.oversized);
  assert.equal(oversized.pendingCorrectionCount, 1, 'detail count is the capped actionable list length');
  assert.equal(oversized.correctionProposals[0]?.status, 'approving');
  assert.ok(!('usageRecorded' in oversized));
  let recovered = '';
  let charOffset = 0;
  for (;;) {
    const part = await detail({ eventId: huge.eventId, revision, charOffset: String(charOffset) });
    assert.ok('eventSlice' in part && part.eventSlice.length <= 8_000);
    assert.equal(part.charOffset, charOffset);
    assert.deepEqual(part.readRef, { kind: 'message', threadId: huge.threadId, messageId: huge.messageId });
    recovered += part.eventSlice;
    if (part.nextCharOffset === undefined) break;
    charOffset = part.nextCharOffset;
  }
  assert.equal(recovered, JSON.stringify({ ...huge, revision }));
  assert.deepEqual(await detail({ eventId: foreign.eventId, charOffset: 'abc' }), {
    status: 404,
    error: 'Event not found',
  });
  assert.deepEqual(await detail({ eventId: huge.eventId, charOffset: 'abc', revision: 'stale' }), {
    status: 409,
    error: 'Revision changed',
  });
  assert.deepEqual(await detail({ eventId: huge.eventId, charOffset: '0' }), {
    status: 400,
    error: 'Revision required',
  });
  assert.deepEqual(await detail({ eventId: huge.eventId, charOffset: String(recovered.length), revision }), {
    status: 400,
    error: 'Invalid charOffset',
  });

  assert.deepEqual(await source(foreign.eventId, revision), { status: 404, error: 'Event not found' });
  assert.deepEqual(await source(huge.eventId, 'stale'), { status: 409, error: 'Revision changed' });
  assert.equal(sourceRequests, 0, 'private/stale events never yield native coordinates');
  const available = await source(huge.eventId, revision);
  assert.ok('sources' in available && available.status === 'ready');
  revoked = true;
  assert.deepEqual(await source(huge.eventId, revision), { status: 'unavailable', sources: [] });

  const changed = '替🙂\\'.repeat(30_000);
  assert.equal(changed.length, huge.summary.length);
  const corrected = storage.events.correctEvent({
    ownerUserId: owner,
    eventId: huge.eventId,
    requestId: 'equal-length-event-correction',
    expectedRevision: revision,
    patch: { summary: changed },
    updatedAt: 10_002,
  });
  assert.equal(corrected.outcome, 'applied');
  assert.deepEqual(await detail({ eventId: huge.eventId, revision, charOffset: '8000' }), {
    status: 409,
    error: 'Revision changed',
  });
});

test('callback event views replay pre-cutover F321 read receipts and retain delivery-specific exclusions', async (t) => {
  const storage = await fixture(t);
  const visible = storage.events.markEvent(event('visible', 100), owner).event;
  assert.ok(visible);
  const revision = eventMemoryRevision(visible);
  const principal = {
    kind: 'invocation',
    userId: owner,
    catId: 'reviewer',
    threadId: 'thread-fixture',
    invocationId: 'child',
    parentInvocationId: 'parent',
  } as const;
  const caller: MatterCallAuthority = {
    userId: owner,
    viewer: { type: 'cat', catId: 'reviewer' },
    threadId: 'thread-fixture',
    invocationId: 'child',
  };
  const dispatch = await createEventPageDispatcher(storage, {
    caller: async () => caller,
    assertCurrent: async () => {},
  });
  const semantics = { method: 'GET', route: '/api/memory/events', params: {}, query: {} };
  const hash = (value: unknown) =>
    createHash('sha256')
      .update(
        JSON.stringify(value, (_key, part: unknown) =>
          part && typeof part === 'object' && !Array.isArray(part)
            ? Object.fromEntries(Object.entries(part).sort(([a], [b]) => a.localeCompare(b)))
            : part,
        ),
      )
      .digest('hex');
  const requestKey = hash([owner, principal.catId, 'legacy-read']);
  const digest = hash([
    JSON.stringify([owner, principal.catId, 'invocation', principal.threadId, 'parent']),
    semantics,
    [
      {
        family: 'event',
        anchor: 'event-memory:' + visible.eventId,
        sourceRevision: revision,
        memoryRevision: revision,
      },
    ],
  ]);
  storage.db
    .prepare(`INSERT INTO memory_direct_read_requests
    (request_key,owner_user_id,consumer_cat_id,principal_kind,thread_id,invocation_id,request_digest,occurred_at)
    VALUES (?,?,?,?,?,?,?,?)`)
    .run(requestKey, owner, principal.catId, 'invocation', principal.threadId, 'parent', digest, 100);
  const list = (readRequestId?: unknown, requestSemantics: unknown = semantics) =>
    dispatch({
      operation: 'event.view.list',
      input: { filters: {}, callbackEnvelope: true, acknowledgement: { principal, readRequestId, requestSemantics } },
    }).then(eventPageResultSchemas['event.view.list'].parse);
  const legacy = await list('legacy-read');
  assert.ok('events' in legacy && legacy.usageRecorded);
  assert.equal(storage.db.prepare('SELECT COUNT(*) FROM memory_direct_read_requests').pluck().get(), 1);
  assert.deepEqual(await list('legacy-read', { ...semantics, query: { limit: 50 } }), {
    status: 409,
    error: 'memory_read_request_changed',
    readRequestId: 'legacy-read',
  });
  assert.deepEqual(await list('  '), { status: 400, error: 'invalid_read_request' });
  const withoutRequestId = await list();
  assert.ok('events' in withoutRequestId && withoutRequestId.usageRecorded === false);
  const recorded = await list('current-read');
  assert.ok('events' in recorded && recorded.usageRecorded);
  assert.equal(storage.db.prepare('SELECT source_revision FROM memory_direct_read_events').pluck().get(), revision);

  const huge = storage.events.markEvent(event('huge', 101, 'x'.repeat(30_000)), owner).event;
  assert.ok(huge);
  const preview = await list('giant-preview');
  assert.ok('events' in preview && preview.events[0]?.summaryTruncated);
  assert.equal(
    storage.db.prepare('SELECT COUNT(*) FROM memory_direct_read_events').pluck().get(),
    1,
    'preview is no successful read',
  );
  const oversized = await dispatch({
    operation: 'event.view.detail',
    input: {
      eventId: huge.eventId,
      acknowledgement: { principal, readRequestId: ' ', requestSemantics: semantics },
    },
  }).then(eventPageResultSchemas['event.view.detail'].parse);
  assert.ok(
    'oversized' in oversized && !('usageRecorded' in oversized),
    'oversized response skips malformed read id just as the old route',
  );
  const denied = await dispatch({
    operation: 'event.view.list',
    input: {
      filters: {},
      acknowledgement: {
        principal: { ...principal, userId: 'other' },
        readRequestId: 'foreign',
        requestSemantics: semantics,
      },
    },
  });
  assert.deepEqual(denied, { status: 403, error: 'owner scope required' });
});


test('event list keeps newest-first default paging, exact filter combinations and empty matches', async (t) => {
  const storage = await fixture(t);
  for (let index = 1; index <= 60; index++) {
    storage.events.markEvent({
      ...event(`page-${index}`, index, 'note'),
      relatedHarness: null,
      ...(index === 52 ? { trigger: 'cat_brake' as const } : {}),
      ...(index === 53 ? { threadId: 'other-owned-thread' } : {}),
      ...(index === 54 ? { cat: 'contributor' } : {}),
    }, owner);
  }
  storage.events.markEvent(event('foreign-newer', 80), 'foreign-owner');
  const dispatch = await createEventPageDispatcher(storage, {
    caller: async () => ({ userId: owner, viewer: { type: 'user' }, threadId: 'default', invocationId: 'browser' }),
    assertCurrent: async () => {},
  });
  const list = async (filters = {}) => {
    const page = eventPageResultSchemas['event.view.list'].parse(await dispatch({ operation: 'event.view.list', input: { filters } }));
    assert.ok('events' in page);
    return page;
  };
  const first = await list();
  assert.deepEqual(first.meta, { count: 50, limit: 50, offset: 0, hasMore: true, nextOffset: 50 });
  assert.deepEqual(first.events.map(({ timestamp }) => timestamp), Array.from({ length: 50 }, (_, index) => 60 - index));
  assert.deepEqual((await list({ offset: first.meta.nextOffset })).events.map(({ messageId }) => messageId),
    Array.from({ length: 10 }, (_, index) => `page-${10 - index}`));
  assert.deepEqual((await list({ trigger: 'cat_brake' })).events.map(({ messageId }) => messageId), ['page-52']);
  assert.deepEqual((await list({ cat: 'reviewer', threadId: 'thread-fixture', since: 53, until: 55 })).events.map(({ messageId }) => messageId), ['page-55']);
  assert.deepEqual((await list({ since: 52, until: 54 })).events.map(({ timestamp }) => timestamp), [54, 53, 52]);
  const window = await list({ limit: 2, offset: 2 });
  assert.deepEqual(window.meta, { count: 2, limit: 2, offset: 2, hasMore: true, nextOffset: 4 });
  assert.deepEqual(window.events.map(({ timestamp }) => timestamp), [58, 57]);
  assert.deepEqual(await list({ threadId: 'missing' }), { events: [], meta: { count: 0, limit: 50, offset: 0, hasMore: false } });
});

test('event usage counts delivered callback revisions once across correction and forget', async (t) => {
  const storage = await fixture(t);
  storage.db.exec("INSERT INTO schema_version (version, applied_at) VALUES (82, '2026-11-23T00:00:00.000Z')");
  const visible = storage.events.markEvent(event('usage-visible', 100), owner).event;
  assert.ok(visible);
  const eventId = visible.eventId;
  const revision = eventMemoryRevision(visible);
  const ownerCaller = { userId: owner, viewer: { type: 'user' }, threadId: 'default', invocationId: 'browser' } as const;
  const principal = { kind: 'invocation', userId: owner, catId: 'reviewer', threadId: 'thread-fixture', invocationId: 'child' } as const;
  const catCaller = { userId: owner, viewer: { type: 'cat', catId: 'reviewer' }, threadId: principal.threadId, invocationId: principal.invocationId } as const;
  let caller: MatterCallAuthority = ownerCaller;
  const source = { caller: async () => caller, assertCurrent: async () => {} };
  const dispatchPage = await createEventPageDispatcher(storage, source);
  const dispatchUsage = createEventCorrectionDispatcher(storage, source);
  const semantics = { method: 'GET', route: '/api/memory/events', params: {}, query: {} };
  const list = (limit?: number) => dispatchPage({
    operation: 'event.view.list',
    input: {
      filters: { limit },
      acknowledgement: { principal, readRequestId: 'event-read-1', requestSemantics: { ...semantics, query: limit ? { limit } : {} } },
    },
  }).then(eventPageResultSchemas['event.view.list'].parse);
  const usage = (rev: string) => dispatchUsage({ operation: 'event.read_usage', input: { eventId, revision: rev } });
  const browser = eventPageResultSchemas['event.view.list'].parse(await dispatchPage({ operation: 'event.view.list', input: { filters: {} } }));
  assert.ok('events' in browser && !('usageRecorded' in browser));
  assert.equal(storage.db.prepare('SELECT COUNT(*) FROM memory_direct_read_events').pluck().get(), 0);
  caller = catCaller;
  const read = await list();
  assert.ok('events' in read && read.usageRecorded);
  assert.deepEqual(await list(), read);
  assert.deepEqual(await list(1), { status: 409, error: 'memory_read_request_changed', readRequestId: 'event-read-1' });
  assert.deepEqual(storage.db.prepare('SELECT source_anchor, source_revision FROM memory_direct_read_events').all(), [
    { source_anchor: `event-memory:${eventId}`, source_revision: revision },
  ]);
  assert.deepEqual(await usage(revision), { status: 403, error: 'Owner required' });
  caller = ownerCaller;
  const first = await usage(revision);
  assert.ok('currentVersion' in first);
  assert.deepEqual(first.currentVersion, { read: 1, directRead: 1, cueDrill: 0 });
  const corrected = storage.events.correctEvent({
    ownerUserId: owner, eventId, expectedRevision: revision, requestId: 'usage-correction',
    patch: { summary: 'Corrected event' }, updatedAt: 200,
  });
  assert.equal(corrected.outcome, 'applied');
  assert.deepEqual(await usage(revision), { status: 409, error: 'Revision changed' });
  const updated = storage.events.getEvent(eventId);
  assert.ok(updated);
  const nextRevision = eventMemoryRevision(updated);
  const after = await usage(nextRevision);
  assert.ok('currentVersion' in after);
  assert.equal(after.currentVersion.read, 0);
  assert.equal(after.allVersions.read, 1);
  caller = catCaller;
  const detail = eventPageResultSchemas['event.view.detail'].parse(await dispatchPage({
    operation: 'event.view.detail',
    input: { eventId, acknowledgement: { principal, readRequestId: 'event-read-2', requestSemantics: { ...semantics, route: '/api/memory/events/:eventId', params: { eventId } } } },
  }));
  assert.ok('usageRecorded' in detail && detail.usageRecorded);
  caller = ownerCaller;
  const final = await usage(nextRevision);
  assert.ok('currentVersion' in final);
  assert.equal(final.currentVersion.read, 1);
  assert.equal(final.allVersions.read, 2);
  assert.equal(storage.events.hardForgetEvent({ ownerUserId: owner, eventId, expectedRevision: nextRevision, requestId: 'usage-forget' }).outcome, 'forgotten');
  assert.deepEqual(await usage(nextRevision), { status: 404, error: 'not_available' });
  assert.equal(storage.db.prepare('SELECT COUNT(*) FROM memory_direct_read_events').pluck().get(), 2);
});
