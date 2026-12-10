import { eventDispatchSchema } from '@clowder-ai/plugin-memory-contract/event';
import type { PluginMessagingHost, PluginThreadHost } from '@clowder-ai/plugin-sdk';
import type { EventMemoryStore } from '../events/EventMemoryStore.js';
import { backfillOwnedEvents } from './event-backfill.js';
import { parseMagicWordMeanings } from './magic-word-backfill.js';

type EventThreads = Pick<PluginThreadHost, 'list' | 'readMessages' | 'history'>;

export async function dispatchEvent(
  store: EventMemoryStore,
  source: { caller(): Promise<{ userId: string }>; assertCurrent(): Promise<void> },
  value: unknown,
  threads?: EventThreads,
  messaging?: Pick<PluginMessagingHost, 'get'>,
) {
  const request = eventDispatchSchema.parse(value);
  if (request.operation === 'event.backfill') {
    if (!threads || !messaging) throw new Error('event_backfill_requires_conversation_ports');
    return backfillOwnedEvents(store, source, { threads, messaging }, request.input.governanceContent);
  }
  const { userId: ownerUserId } = await source.caller();
  switch (request.operation) {
    case 'event.magic_word_meanings':
      await source.assertCurrent();
      return { magicWords: parseMagicWordMeanings(request.input.governanceContent) };
    case 'event.get': {
      const event = store.getEvent(request.input.eventId);
      return event?.ownerUserId === ownerUserId ? event : null;
    }
    case 'event.brake_source': {
      const event = store.getEvent(request.input.eventId);
      if (!event || event.ownerUserId !== ownerUserId || event.trigger !== 'human_brake' || event.confidence === 'low')
        return { title: null, canOpen: false };
      if (!threads?.history) throw new Error('message_navigation_unavailable');
      await source.assertCurrent();
      const response = await threads.history(event.threadId, { kind: 'navigation', messageId: event.messageId });
      await source.assertCurrent();
      return response.kind === 'navigation' && response.target
        ? { ...response.target, canOpen: true }
        : { title: null, canOpen: false };
    }
    case 'event.list':
      return store.listEvents({ ...request.input, ownerUserId });
    case 'event.by_coordinate':
      return store.getByCoord(request.input.threadId, request.input.messageId, ownerUserId);
    case 'event.action_evidence':
      return store.getOwnerActionEvidence(request.input.eventId, ownerUserId, request.input.requestId);
    case 'event.mark': {
      await source.assertCurrent();
      try {
        return store.markEvent(request.input, ownerUserId);
      } catch (error) {
        store.appendDeadLetter(request.input, ownerUserId, String(error));
        throw error;
      }
    }
    case 'event.correct':
      await source.assertCurrent();
      return store.correctEvent({ ...request.input, ownerUserId });
    case 'event.retire':
      await source.assertCurrent();
      return store.retireEvent({ ...request.input, ownerUserId });
    case 'event.forget':
      await source.assertCurrent();
      return store.hardForgetEvent({ ...request.input, ownerUserId });
  }
}
