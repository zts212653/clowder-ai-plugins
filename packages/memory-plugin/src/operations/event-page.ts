import {
  type EventPageDispatch,
  type EventViewListPage,
  type MemoryEventPageSourcePort,
  eventPageDispatchSchema,
  eventViewCorrectionCountsSchema,
  eventViewCorrectionListSchema,
  eventViewSourceResultSchema,
} from '@clowder-ai/plugin-memory-contract/proposals';
import { z } from 'zod';
import { eventMemoryRevision, type StoredEventMemoryLifecycle } from '../events/EventMemoryStore.js';
import type { MemoryHostPorts } from '../host-port.js';
import type { openMemoryStorage } from '../open-memory-storage.js';
import { DIRECT_MEMORY_READ_SCHEMA } from '../people/direct-read-schema.js';
import {
  MemoryDirectReadConflict,
  type MemoryReadItem,
  memoryReadRequestDigest,
  recordMemoryDirectRead,
} from '../people/MemoryDirectReadEvidence.js';

import type { openWorkerEventCorrections } from './event-owned-corrections.js';

const maxEventResponseChars = 24_000;
const maxEventSliceChars = 8_000;
const requestIdSchema = z.string().trim().min(1).max(200).optional();
type Acknowledgement = NonNullable<
  Extract<EventPageDispatch, { operation: 'event.view.detail' }>['input']['acknowledgement']
>;
type EventObservation = Pick<StoredEventMemoryLifecycle, 'eventId'> & { revision: string; summaryTruncated?: boolean };

function drillDown(eventId: string, revision: string) {
  return {
    path: '/api/memory/events/' + encodeURIComponent(eventId) + '?revision=' + encodeURIComponent(revision),
    charOffset: 0,
    revision,
    tool: 'cat_cafe_list_events' as const,
    args: { eventId, charOffset: 0, revision },
  };
}

function fitEventListPage(
  window: readonly StoredEventMemoryLifecycle[],
  limit: number,
  offset: number,
  counts: ReadonlyMap<string, number>,
  maxChars: number,
): EventViewListPage {
  const events: EventViewListPage['events'] = [];
  const page = (items: EventViewListPage['events']) => {
    const hasMore = items.length < window.length;
    return {
      events: items,
      meta: { count: items.length, limit, offset, hasMore, ...(hasMore ? { nextOffset: offset + items.length } : {}) },
    };
  };
  for (const event of window.slice(0, limit)) {
    const revision = eventMemoryRevision(event);
    const projected = { ...event, revision, pendingCorrectionCount: counts.get(event.eventId) ?? 0 };
    if (JSON.stringify(page([...events, projected])).length <= maxChars) {
      events.push(projected);
      continue;
    }
    if (events.length) break;
    const preview = {
      ...projected,
      summary: event.summary.slice(0, 120),
      relatedHarness: event.relatedHarness?.slice(0, 4) ?? null,
      summaryTruncated: true as const,
      originalSummaryChars: event.summary.length,
      drillDown: drillDown(event.eventId, revision),
    };
    if (JSON.stringify(page([preview])).length > maxChars)
      throw new Error('Event source reference exceeds the bounded response budget');
    events.push(preview);
    break;
  }
  return page(events);
}

export async function createEventPageDispatcher(
  storage: Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'events' | 'runWrite'>,
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  native?: MemoryEventPageSourcePort,
  proposals?: Pick<Awaited<ReturnType<typeof openWorkerEventCorrections>>, 'countCorrections' | 'listCorrections'>,
) {
  await storage.runWrite(() => storage.db.exec(DIRECT_MEMORY_READ_SCHEMA));
  async function finishRead<T extends object>(
    result: T,
    items: readonly EventObservation[],
    acknowledgement: Acknowledgement | undefined,
  ) {
    await source.assertCurrent();
    if (!acknowledgement) return result;
    const { principal, requestSemantics } = acknowledgement;
    const requestId = requestIdSchema.safeParse(acknowledgement.readRequestId);
    if (!requestId.success) return { status: 400 as const, error: 'invalid_read_request' };
    const readRequestId = requestId.data;
    const envelope = { ...result, ...(readRequestId ? { readRequestId } : {}), usageRecorded: false };
    if (!readRequestId) return envelope;
    const observations: MemoryReadItem[] = items
      .filter((item) => !item.summaryTruncated)
      .map(({ eventId, revision }) => ({
        family: 'event',
        anchor: 'event-memory:' + eventId,
        sourceRevision: revision,
        memoryRevision: revision,
      }));
    const digest = memoryReadRequestDigest(principal, requestSemantics, observations);
    try {
      await storage.runWrite(async () => {
        await source.assertCurrent();
        recordMemoryDirectRead(storage.db, principal, readRequestId, observations, digest);
      });
      return { ...envelope, usageRecorded: true };
    } catch (error) {
      if (error instanceof MemoryDirectReadConflict)
        return { status: 409 as const, error: error.message, readRequestId };
      await source.assertCurrent();
      return envelope;
    }
  }

  return async (value: unknown) => {
    const request = eventPageDispatchSchema.parse(value);
    const caller = await source.caller();
    const ownerUserId = caller.userId;
    const acknowledgement = request.operation === 'event.view.source' ? undefined : request.input.acknowledgement;
    const principal = acknowledgement?.principal;
    if (
      (caller.viewer.type === 'user' && principal) ||
      (caller.viewer.type === 'cat' &&
        (!principal ||
          principal.userId !== ownerUserId ||
          principal.catId !== caller.viewer.catId ||
          (principal.kind === 'invocation' &&
            (principal.threadId !== caller.threadId || principal.invocationId !== caller.invocationId))))
    )
      return { status: 403 as const, error: 'owner scope required' };
    await source.assertCurrent();

    if (request.operation === 'event.view.list') {
      const { filters, callbackEnvelope } = request.input;
      const { limit = 50, offset = 0 } = filters;
      const window = storage.events.listEvents({ ...filters, limit: limit + 1, offset, ownerUserId });
      const eventIds = window.slice(0, limit).map(({ eventId }) => eventId);
      const corrections = proposals
        ? proposals.countCorrections(ownerUserId, eventIds)
        : native?.countCorrections
          ? eventViewCorrectionCountsSchema.parse(await native.countCorrections({ eventIds }))
          : [];
      const counts = new Map(corrections.map(({ eventId, count }) => [eventId, count]));
      const page = fitEventListPage(
        window,
        limit,
        offset,
        counts,
        maxEventResponseChars - (callbackEnvelope ? 400 : 0),
      );
      return finishRead(page, page.events, acknowledgement);
    }

    const { eventId, revision: requestedRevision } = request.input;
    if (request.operation === 'event.view.source') {
      if (!requestedRevision) return { status: 400 as const, error: 'Revision required' };
      if (!native?.readSource) return { status: 503 as const, error: 'Source reader unavailable' };
    }
    const event = storage.events.getEvent(eventId);
    if (!event || event.ownerUserId !== ownerUserId) return { status: 404 as const, error: 'Event not found' };
    const revision = eventMemoryRevision(event);

    if (request.operation === 'event.view.source') {
      if (requestedRevision !== revision) return { status: 409 as const, error: 'Revision changed' };
      const { threadId, messageId } = event;
      const result = eventViewSourceResultSchema.parse(await native!.readSource!({ eventId, threadId, messageId }));
      await source.assertCurrent();
      if (
        result.status === 'ready' &&
        (result.sources[0].threadId !== threadId || result.sources[0].messageId !== messageId)
      )
        return { status: 'unavailable' as const, sources: [] };
      return result;
    }

    const correctionProposals = proposals
      ? proposals.listCorrections(ownerUserId, eventId)
      : native?.listCorrections
        ? eventViewCorrectionListSchema.parse(await native.listCorrections({ eventId }))
        : [];
    await source.assertCurrent();
    const snapshot = { ...event, revision };
    const readRef = { kind: 'message' as const, threadId: event.threadId, messageId: event.messageId };
    const details = { pendingCorrectionCount: correctionProposals.length, correctionProposals };
    if (requestedRevision !== undefined && requestedRevision !== revision)
      return { status: 409 as const, error: 'Revision changed' };

    const serialized = JSON.stringify(snapshot);
    if (request.input.charOffset !== undefined) {
      if (!requestedRevision) return { status: 400 as const, error: 'Revision required' };
      const charOffset = Number(request.input.charOffset);
      if (
        !/^\d+$/.test(request.input.charOffset) ||
        !Number.isSafeInteger(charOffset) ||
        charOffset >= serialized.length
      )
        return { status: 400 as const, error: 'Invalid charOffset' };
      const eventSlice = serialized.slice(charOffset, charOffset + maxEventSliceChars);
      const nextCharOffset = charOffset + eventSlice.length;
      return finishRead(
        {
          revision,
          eventSlice,
          charOffset,
          totalChars: serialized.length,
          ...(nextCharOffset < serialized.length ? { nextCharOffset } : {}),
          readRef,
        },
        [snapshot],
        acknowledgement,
      );
    }

    if (serialized.length <= maxEventResponseChars)
      return finishRead({ ...snapshot, readRef, ...details }, [snapshot], acknowledgement);
    return {
      eventId,
      revision,
      status: event.status,
      ...details,
      oversized: true as const,
      eventChars: serialized.length,
      readRef,
      drillDown: drillDown(eventId, revision),
    };
  };
}
