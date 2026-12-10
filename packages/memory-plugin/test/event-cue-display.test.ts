import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import { EventMemoryStore, eventMemoryRevision } from '../src/events/EventMemoryStore.js';
import { readEventCueAvailability, readEventCueMetadata } from '../src/operations/event-cue-display.js';

test('Event Cue distinguishes durable Recall metadata from temporary prompt-source availability', async (t) => {
  const ownerUserId = 'owner';
  const threadId = 'shared/thread';
  const messageId = 'original message';
  const timestamp = 1_000_000;
  const lastAvailable = timestamp + 15 * 60_000;
  const store = new EventMemoryStore(':memory:', (path) => new Database(path));
  await store.initialize();
  t.after(() => store.close());
  const marked = store.markEvent(
    {
      type: 'scaffold',
      trigger: 'human_brake',
      cat: 'codex',
      threadId,
      messageId,
      timestamp,
      summary: '  A bounded historical Event title.  ',
      cognitiveTransition: null,
      relatedHarness: ['private harness content'],
      confidence: 'high',
    },
    ownerUserId,
  ).event;
  assert.ok(marked);
  const coordinate = {
    ownerUserId,
    threadId,
    anchor: 'event-memory:' + marked.eventId,
    revision: eventMemoryRevision(marked),
  };
  let originalVisible = true;
  const metadata = (input = coordinate) =>
    readEventCueMetadata(store, input, async (original) => {
      assert.deepEqual(original, { threadId, messageId });
      return originalVisible;
    });
  const messageHref = '/thread/shared%2Fthread?message=original%20message';
  const expected = {
    kind: 'event',
    title: 'A bounded historical Event title.',
    href: messageHref,
    messageHref,
    memoryHref:
      '/memory?' +
      new URLSearchParams({
        family: 'event',
        memoryId: marked.eventId,
        revision: coordinate.revision,
        from: threadId,
      }),
  };
  assert.deepEqual(await metadata(), expected);
  originalVisible = false;
  assert.deepEqual(await metadata(), { ...expected, href: null, messageHref: null });
  assert.deepEqual(await metadata({ ...coordinate, ownerUserId: 'other' }), {
    kind: 'event',
    href: null,
    titleStatus: 'unavailable',
    sourceUnavailableReason: 'source_forgotten',
  });
  assert.deepEqual(await metadata({ ...coordinate, anchor: 'unsupported:' + marked.eventId }), {
    kind: 'event',
    href: null,
    titleStatus: 'unavailable',
  });

  let messageStatus: 'available' | 'missing' | 'forbidden' = 'available';
  let availabilityReads = 0;
  const availability = (input = coordinate, now = lastAvailable) =>
    readEventCueAvailability(
      store,
      input,
      {
        async messageAvailability(id, original, mode) {
          availabilityReads++;
          assert.deepEqual([id, original, mode], [threadId, messageId, { directUser: true }]);
          return messageStatus;
        },
      },
      now,
    );
  const unavailable = (invalidationReason: string) => ({ status: 'not_available', invalidationReason });
  assert.deepEqual(await availability(), { status: 'available' });
  assert.deepEqual(await availability(coordinate, lastAvailable + 1), unavailable('expired'));
  assert.deepEqual(await metadata(), { ...expected, href: null, messageHref: null });
  messageStatus = 'missing';
  assert.deepEqual(await availability(coordinate, lastAvailable + 1), unavailable('source_forgotten'));
  messageStatus = 'forbidden';
  assert.deepEqual(await availability(), unavailable('scope_revoked'));
  const beforeMismatch = availabilityReads;
  assert.deepEqual(await availability({ ...coordinate, threadId: 'another-thread' }), unavailable('scope_revoked'));
  assert.deepEqual(await availability({ ...coordinate, revision: 'stale' }), unavailable('source_corrected'));
  assert.deepEqual(await availability({ ...coordinate, ownerUserId: 'other' }), unavailable('source_forgotten'));
  assert.equal(availabilityReads, beforeMismatch);

  assert.equal(
    store.retireEvent({
      eventId: marked.eventId,
      ownerUserId,
      expectedRevision: coordinate.revision,
      requestId: 'retire',
      updatedAt: timestamp + 1,
    }).outcome,
    'applied',
  );
  assert.deepEqual(await metadata(), {
    kind: 'event',
    href: null,
    titleStatus: 'unavailable',
    sourceUnavailableReason: 'source_corrected',
  });
  assert.deepEqual(await availability(), unavailable('source_corrected'));
  const retired = store.getEvent(marked.eventId);
  assert.ok(retired);
  assert.equal(
    store.hardForgetEvent({
      eventId: marked.eventId,
      ownerUserId,
      expectedRevision: eventMemoryRevision(retired),
      requestId: 'forget',
    }).outcome,
    'forgotten',
  );
  assert.deepEqual(await availability(), unavailable('source_forgotten'));
});
