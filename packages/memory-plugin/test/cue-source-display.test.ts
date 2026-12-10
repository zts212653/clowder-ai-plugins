import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { cueSourceDisplayResultSchema } from '@clowder-ai/plugin-memory-contract/cue';
import type { PluginActionContext, PluginThreadHost } from '@clowder-ai/plugin-sdk';
import Database from 'better-sqlite3';
import { MemoryCueEpisodeStore } from '../src/cue/MemoryCueEpisodeStore.js';
import { EventMemoryStore, eventMemoryRevision } from '../src/events/EventMemoryStore.js';
import { createCueSourceDisplayDispatch } from '../src/operations/cue-source-display.js';

test('owner-only Event Cue display proves retained invocation scope and exact private metadata receipt', async (t) => {
  const db = new Database(':memory:');
  db.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  const episodes = new MemoryCueEpisodeStore(db);
  const events = new EventMemoryStore(':memory:', (path) => new Database(path));
  await events.initialize();
  t.after(() => {
    events.close();
    db.close();
  });

  const ownerUserId = 'second-owner';
  const threadId = 'default';
  const invocationId = 'legacy-unknown-turn';
  const consumerCatId = 'codex';
  const messageId = 'event-original';
  const cueId = 'legacy-private-cue';
  const actor = {
    userId: ownerUserId,
    threadId,
    invocationId,
    catId: 'user',
    browserAuthority: 'session',
    async assertCurrent() {},
  } satisfies PluginActionContext;
  const timestamp = Date.now();
  const marked = events.markEvent(
    {
      type: 'scaffold',
      trigger: 'human_brake',
      cat: consumerCatId,
      threadId,
      messageId,
      timestamp,
      summary: 'Event title',
      cognitiveTransition: null,
      relatedHarness: null,
      confidence: 'high',
    },
    ownerUserId,
  ).event;
  assert.ok(marked);
  const coordinate = {
    family: 'event',
    anchor: 'event-memory:' + marked.eventId,
    revision: eventMemoryRevision(marked),
  };
  episodes.append({
    eventId: 'fixture-receipt',
    idempotencyKey: 'fixture-receipt',
    cueId,
    opportunityId: 'fixture-opportunity',
    scope: { ownerUserId, threadId, invocationId },
    consumerCatId,
    resolverFamily: 'event',
    sourceAnchor: coordinate.anchor,
    sourceRevision: coordinate.revision,
    axis: 'consumption',
    consumptionOutcome: 'presented',
    catalogVersion: 9,
    resolverVersion: 1,
    occurredAt: timestamp,
  });

  let binding: Awaited<ReturnType<NonNullable<PluginThreadHost['invocationBinding']>>> = { kind: 'unverified' };
  const overviewThread = 'owner-target';
  const overviewCoordinate = {
    family: 'thread_overview',
    anchor: 'thread-overview:' + overviewThread,
    revision: 'old-hash',
  };
  const overviewCue = { ...overviewCoordinate, cueId: 'overview-receipt', consumerCatId };
  episodes.append({
    eventId: 'overview-receipt',
    idempotencyKey: 'overview-receipt',
    cueId: overviewCue.cueId,
    opportunityId: 'overview-opportunity',
    scope: { ownerUserId, threadId, invocationId },
    consumerCatId,
    resolverFamily: 'thread_overview',
    sourceAnchor: overviewCue.anchor,
    sourceRevision: overviewCue.revision,
    axis: 'consumption',
    consumptionOutcome: 'presented',
    catalogVersion: 9,
    resolverVersion: 1,
    occurredAt: timestamp,
  });
  const [matterReceipt] = episodes.appendMatterRead({
    scope: { ownerUserId, threadId, invocationId },
    consumerCatId,
    details: { matterId: 'matter-target', pageRevision: 2, entries: [{ entryId: 'entry', entryRevision: 'revision' }] },
  });
  assert.ok(matterReceipt);
  const matterCoordinate = {
    family: 'matter',
    anchor: matterReceipt.sourceAnchor,
    revision: matterReceipt.sourceRevision,
    consumerCatId,
  };
  let overviewAvailable = true;
  let publicReply = false;
  let currentOwner = ownerUserId;
  let privateOwnerAccess = true;
  let navigations = 0;
  const dispatch = createCueSourceDisplayDispatch({
    events,
    episodes,
    overview: {
      ownerUserId,
      async read(selected) {
        return overviewAvailable && selected === overviewThread
          ? { threadId: selected, title: 'Bound overview title', revision: overviewCoordinate.revision }
          : null;
      },
    },
    matter: {
      async readReceipt(owner, cat, details, isPublic) {
        assert.deepEqual(
          [owner, cat, details, isPublic],
          [ownerUserId, consumerCatId, matterReceipt!.readDetails, true],
        );
        return {
          status: 'current',
          page: {
            matter: {
              matterId: 'matter-target',
              title: 'Current matter',
              description: 'unused private text',
              status: 'active',
              revision: 2,
              createdAt: 1,
              updatedAt: 2,
            },
            entries: [],
          },
        };
      },
    },
    source: {
      async caller() {
        return {
          userId: currentOwner,
          threadId,
          invocationId,
          viewer: { type: 'user' },
          privateOwnerAccess,
          publicReply,
        };
      },
      async assertCurrent() {},
      async canReadThread(requested) {
        return requested === threadId;
      },
      async messageAvailability() {
        return 'available';
      },
    },
    threads: {
      async invocationBinding(requested) {
        assert.equal(requested, invocationId);
        return binding;
      },
      async history(id, query) {
        assert.equal(id, threadId);
        assert.deepEqual(query, { kind: 'navigation', messageId });
        navigations++;
        return { kind: 'navigation', target: { threadId, messageId, title: 'Shared thread' } };
      },
    },
  });
  const metadata = { kind: 'metadata', ...coordinate, cueId, consumerCatId };
  const availability = { kind: 'availability', ...coordinate };
  const read = async (input: unknown, current: PluginActionContext | undefined = actor) =>
    cueSourceDisplayResultSchema.parse(await dispatch({ operation: 'cue.source_display', input }, current));
  const unavailable = { status: 'not_available' };
  const denied = { ...unavailable, invalidationReason: 'scope_revoked' };
  assert.deepEqual(await read(metadata, { ...actor, browserAuthority: undefined }), denied);
  assert.deepEqual(await read(metadata, { ...actor, catId: consumerCatId }), denied);
  assert.deepEqual(await read({ ...metadata, cueId: 'another-cue' }), unavailable);
  assert.deepEqual(await read({ ...metadata, consumerCatId: 'another-consumer' }), unavailable);
  assert.deepEqual(await read({ ...metadata, revision: 'foreign-revision' }), unavailable);
  assert.equal(navigations, 0);
  const view = await read(metadata);
  assert.equal(view.status, 'metadata');
  assert.equal(view.view.title, 'Event title');
  assert.equal(view.view.href, '/thread/default?message=event-original');
  assert.doesNotMatch(JSON.stringify(view), /original body/);
  assert.deepEqual(await read(availability), unavailable);
  binding = { kind: 'owned', threadId };
  assert.deepEqual(await read(availability), { status: 'available' });
  assert.deepEqual(await read({ ...availability, revision: 'older' }), {
    ...unavailable,
    invalidationReason: 'source_corrected',
  });
  assert.deepEqual(await read({ kind: 'metadata', ...overviewCue }), {
    status: 'metadata',
    view: { kind: 'thread_overview', title: 'Bound overview title', href: '/thread/owner-target' },
  });
  assert.deepEqual(await read({ kind: 'availability', ...overviewCoordinate, consumerCatId }), { status: 'available' });
  assert.deepEqual(await read({ kind: 'availability', ...overviewCoordinate, consumerCatId, revision: 'wrong-hash' }), {
    status: 'not_available',
    invalidationReason: 'source_corrected',
  });
  overviewAvailable = false;
  assert.deepEqual(await read({ kind: 'metadata', ...overviewCue }), {
    status: 'not_available',
    invalidationReason: 'source_forgotten',
  });
  assert.deepEqual(await read({ kind: 'availability', ...matterCoordinate }), denied);
  publicReply = true;
  assert.deepEqual(await read({ kind: 'availability', ...matterCoordinate }), { status: 'available' });
  assert.deepEqual(await read({ kind: 'metadata', ...matterCoordinate, cueId: matterReceipt.cueId }), {
    status: 'metadata',
    view: { kind: 'matter', title: 'Current matter', href: '/memory?matter=matter-target' },
  });
  assert.deepEqual(
    await read({ kind: 'availability', ...matterCoordinate, consumerCatId: 'different-cat' }),
    unavailable,
  );
  binding = { kind: 'foreign' };
  assert.deepEqual(await read(metadata), denied);
  binding = { kind: 'owned', threadId: 'another-thread' };
  assert.deepEqual(await read(metadata), denied);
  currentOwner = 'another-owner';
  assert.deepEqual(await read(metadata), denied);
  currentOwner = ownerUserId;
  privateOwnerAccess = false;
  assert.deepEqual(await read(metadata), denied);
});
