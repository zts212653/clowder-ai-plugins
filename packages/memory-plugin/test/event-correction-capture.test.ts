import assert from 'node:assert/strict';
import test from 'node:test';
import type { StoredEventMemoryLifecycle } from '@clowder-ai/plugin-memory-contract/event';
import {
  type EventCorrectionCaptureInput,
  type EventCorrectionRecord,
  type MemoryEventCorrectionCapturePort,
  eventCorrectionCaptureResultSchema,
} from '@clowder-ai/plugin-memory-contract/proposals';
import { eventMemoryRevision } from '../src/events/EventMemoryStore.js';
import { dispatchEventCorrectionCapture } from '../src/operations/event-correction-capture.js';

const ownerUserId = 'owner';
const sourceThreadId = 'suggestion-thread';
const proposalId = 'event-correction-proposal';
const canonicalSource = {
  threadId: 'event-thread',
  messageId: 'event-message',
};
const event = {
  ...canonicalSource,
  eventId: 'event-id',
  ownerUserId,
  status: 'active',
  type: 'scope_correction',
  trigger: 'human_brake',
  cat: 'clerk',
  timestamp: 100,
  updatedAt: 100,
  summary: 'Original',
  cognitiveTransition: 'scope_correction',
  relatedHarness: ['F321'],
  confidence: 'high',
} satisfies StoredEventMemoryLifecycle;
const input = {
  eventId: event.eventId,
  expectedRevision: eventMemoryRevision(event),
  reason: 'unsupported_by_source',
  suggestedPatch: { summary: 'Narrowed', relatedHarness: null },
  clientRequestId: 'event-correction:018f2d5e-9f45-7d8c-a829-88f6440a4f15',
} satisfies EventCorrectionCaptureInput;

function fixture() {
  const calls: string[] = [];
  const control = {
    target: { ...event } as StoredEventMemoryLifecycle,
    threadId: sourceThreadId,
    latest: true,
    canOpen: true,
    originEligible: true,
    lostCardAck: false,
    reserved: false,
    draft: undefined as EventCorrectionRecord | undefined,
  };
  const port: MemoryEventCorrectionCapturePort = {
    async lookupEventCorrectionCapture() {
      calls.push('dedup');
      return control.reserved ? proposalId : null;
    },
    async readEventCorrectionCapture(reference) {
      calls.push('read');
      assert.deepEqual(reference, { proposalId });
      return control.draft ? { status: 'owned', proposal: { ...control.draft } } : { status: 'missing' };
    },
    async isEventCorrectionCaptureLatest() {
      calls.push('latest');
      return control.latest;
    },
    async checkEventCorrectionCaptureSource(coordinate) {
      calls.push('source');
      assert.deepEqual(coordinate, canonicalSource);
      return control.canOpen;
    },
    async reserveEventCorrectionCapture() {
      calls.push('reserve');
      const reserved = !control.reserved;
      control.reserved = true;
      return { proposalId, reserved };
    },
    async createEventCorrectionCapture(reference) {
      calls.push('stage');
      assert.deepEqual(reference, { proposalId });
      assert.equal(control.draft, undefined);
      control.draft = {
        proposalId,
        eventId: event.eventId,
        expectedRevision: input.expectedRevision,
        reason: input.reason,
        suggestedPatch: input.suggestedPatch,
        ownerUserId,
        sourceCatId: 'clerk',
        sourceThreadId,
        source: canonicalSource,
        status: 'pending',
        publicationState: 'staged',
        createdAt: 200,
      };
      return { ...control.draft };
    },
    async releaseEventCorrectionCapture(reference) {
      calls.push('release');
      assert.deepEqual(reference, { proposalId });
      if (!control.draft) control.reserved = false;
    },
    async isEventCorrectionCaptureOriginCurrent(reference) {
      calls.push('saved-origin');
      assert.deepEqual(reference, { proposalId });
      return control.originEligible;
    },
    async publishEventCorrectionCapture(reference) {
      calls.push('publish');
      assert.deepEqual(reference, { proposalId });
      assert.equal(control.draft?.publicationState, 'staged');
      if (control.lostCardAck) throw new Error('Card commit unavailable');
      control.draft.publicationState = 'anchored';
    },
  };
  return {
    calls,
    control,
    run: async (requested: EventCorrectionCaptureInput = input) =>
      eventCorrectionCaptureResultSchema.parse(
        await dispatchEventCorrectionCapture(
          {
            getEvent(eventId) {
              calls.push('event');
              return eventId === event.eventId ? control.target : null;
            },
          },
          {
            async caller() {
              return {
                userId: ownerUserId,
                viewer: { type: 'cat', catId: 'clerk' },
                threadId: control.threadId,
                invocationId: 'turn',
              };
            },
            async assertCurrent() {},
          },
          port,
          { operation: 'event.correction.propose', input: requested },
        ),
      ),
  };
}

test('F321 staged capture keeps its original target and replays before freshness without an Owner effect', async () => {
  const { control, calls, run } = fixture();
  control.lostCardAck = true;
  await assert.rejects(() => run(), /Card commit unavailable/);
  assert.deepEqual(calls.splice(0), ['dedup', 'latest', 'event', 'source', 'reserve', 'stage', 'publish', 'release']);
  assert.equal(control.draft?.publicationState, 'staged');
  assert.deepEqual(control.draft?.source, canonicalSource);
  assert.deepEqual(control.target, event);

  control.latest = false;
  control.threadId = 'retry-in-a-different-thread';
  assert.deepEqual(await run(), {
    statusCode: 409,
    error: 'Staged proposal recovery must run in its original thread',
    status: 'origin_thread_required',
    sourceThreadId,
  });
  assert.deepEqual(calls.splice(0), ['dedup', 'read']);
  control.threadId = sourceThreadId;
  assert.deepEqual(await run({ ...input, suggestedPatch: { summary: 'New patch' } }), {
    statusCode: 409,
    error: 'client_request_conflict',
  });
  assert.deepEqual(calls.splice(0), ['dedup', 'read']);
  control.lostCardAck = false;
  assert.deepEqual(await run(), {
    proposalId,
    status: 'pending',
    recovered: true,
  });
  assert.deepEqual(calls.splice(0), ['dedup', 'read', 'saved-origin', 'publish']);
  assert.deepEqual(await run(), {
    proposalId,
    status: 'pending',
    deduped: true,
  });
  assert.deepEqual(calls.splice(0), ['dedup', 'read', 'saved-origin']);
  control.originEligible = false;
  assert.deepEqual(await run(), {
    statusCode: 409,
    error: 'origin_not_eligible',
  });
  assert.deepEqual(control.target, event);
});

test('F321 fresh capture fences target, revision and source before reserving, and retains the in-flight result', async () => {
  const { control, calls, run } = fixture();
  control.latest = false;
  control.target.ownerUserId = 'foreign';
  assert.deepEqual(await run(), { status: 'stale_ignored' });
  assert.deepEqual(calls.splice(0), ['dedup', 'latest']);

  control.latest = true;
  assert.deepEqual(await run(), { statusCode: 404, error: 'Event not found' });
  assert.deepEqual(calls.splice(0), ['dedup', 'latest', 'event']);
  control.target.ownerUserId = ownerUserId;
  control.target.updatedAt++;
  assert.deepEqual(await run(), {
    statusCode: 409,
    error: 'Revision changed',
    code: 'stale_revision',
  });
  assert.deepEqual(calls.splice(0), ['dedup', 'latest', 'event']);
  control.target.updatedAt = event.updatedAt;
  control.canOpen = false;
  assert.deepEqual(await run(), {
    statusCode: 409,
    error: 'Event source unavailable',
    code: 'source_unavailable',
  });
  assert.deepEqual(calls.splice(0), ['dedup', 'latest', 'event', 'source']);
  control.canOpen = true;
  control.reserved = true;
  assert.deepEqual(await run(), {
    statusCode: 503,
    error: 'Proposal reservation in-flight',
    status: 'retryable',
    retryAfter: 1,
  });
  assert.deepEqual(calls, ['dedup', 'read', 'latest', 'event', 'source', 'reserve', 'read']);
  assert.equal(control.draft, undefined);
});
