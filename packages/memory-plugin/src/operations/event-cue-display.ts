import type { CueRecallSourceView } from '@clowder-ai/plugin-memory-contract/cue';
import { type EventMemoryStore, eventMemoryRevision } from '../events/EventMemoryStore.js';
import type { MemoryHostPorts } from '../host-port.js';

const eventAnchorPrefix = 'event-memory:';
const eventCueWindowMs = 15 * 60_000;

type Events = Pick<EventMemoryStore, 'getEvent'>;
type Coordinate = { ownerUserId: string; threadId: string; anchor: string; revision: string };
type Original = { threadId: string; messageId: string };
type Reason = NonNullable<CueRecallSourceView['sourceUnavailableReason']>;

function currentEvent(events: Events, { ownerUserId, threadId, anchor, revision }: Coordinate) {
  const event = events.getEvent(anchor.slice(eventAnchorPrefix.length));
  if (!event || event.ownerUserId !== ownerUserId) return { reason: 'source_forgotten' } as const;
  if (event.threadId !== threadId) return { reason: 'scope_revoked' } as const;
  if (event.status !== 'active' || eventMemoryRevision(event) !== revision)
    return { reason: 'source_corrected' } as const;
  return { event };
}

export async function readEventCueMetadata(
  events: Events,
  coordinate: Coordinate,
  canOpen: (source: Original) => Promise<boolean>,
): Promise<CueRecallSourceView> {
  const unavailable = (sourceUnavailableReason?: Reason): CueRecallSourceView => ({
    kind: 'event',
    titleStatus: 'unavailable',
    href: null,
    ...(sourceUnavailableReason ? { sourceUnavailableReason } : {}),
  });
  if (!coordinate.anchor.startsWith(eventAnchorPrefix)) return unavailable();
  const { event, reason } = currentEvent(events, coordinate);
  if (!event) return unavailable(reason);
  const original = { threadId: event.threadId, messageId: event.messageId };
  const href = (await canOpen(original))
    ? '/thread/' + encodeURIComponent(original.threadId) + '?message=' + encodeURIComponent(original.messageId)
    : null;
  return {
    kind: 'event',
    title: event.summary.trim().slice(0, 240) || undefined,
    href,
    messageHref: href,
    memoryHref:
      '/memory?' +
      new URLSearchParams({
        family: 'event',
        memoryId: event.eventId,
        revision: coordinate.revision,
        from: coordinate.threadId,
      }),
  };
}

export async function readEventCueAvailability(
  events: Events,
  coordinate: Coordinate,
  source: Required<Pick<MemoryHostPorts['memorySource'], 'messageAvailability'>>,
  now: number = Date.now(),
): Promise<{ status: 'available' } | { status: 'not_available'; invalidationReason: Reason | 'expired' }> {
  const unavailable = (invalidationReason: Reason | 'expired') => ({
    status: 'not_available' as const,
    invalidationReason,
  });
  if (!coordinate.anchor.startsWith(eventAnchorPrefix)) return unavailable('source_forgotten');
  const { event, reason } = currentEvent(events, coordinate);
  if (!event) return unavailable(reason);
  const original = await source.messageAvailability(event.threadId, event.messageId, { directUser: true });
  if (original !== 'available') return unavailable(original === 'missing' ? 'source_forgotten' : 'scope_revoked');
  if (now > event.timestamp + eventCueWindowMs) return unavailable('expired');
  return { status: 'available' };
}
