import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DeviceRecord } from '../pairing/devices.js';
import { snoozeWaiting } from '../upstream/reads.js';
import { HttpError, readJson, sendJson, str, upstreamFailure } from './io.js';
import type { RouteServices } from './routes.js';

/** Most waiting ids one Not now may carry: the merged card's "all of them", or every item a row's peek shows. */
const SNOOZE_MAX_IDS = 1000;
/** The host takes at most this many ids per call. */
const SNOOZE_BATCH = 200;
/** The host's limit for one waiting id. */
const WAITING_ID_MAX_CHARS = 600;

export interface HomeRouteGuards {
  /** A request body is read after the key check: a revoke may have landed meanwhile. */
  readonly requireNotRevoked: (device: DeviceRecord) => void;
  readonly requireConversation: (id: string) => Promise<void>;
}

/** The routes that change what home shows: pinning a conversation, and Not now for waiting items. */
export function createHomeRoutes(s: RouteServices, guards: HomeRouteGuards) {
  /** `PUT /v1/conversations/:id/home` `{"onHome": boolean}`: add or remove only the 「首页」 label. */
  async function setHome(threadId: string, device: DeviceRecord, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson(req);
    if (typeof body.onHome !== 'boolean') throw new HttpError(400, 'bad_request', 'onHome must be true or false');
    guards.requireNotRevoked(device);
    await guards.requireConversation(threadId);
    let found: boolean;
    try {
      found = await s.labels.setOnHome(threadId, body.onHome);
    } catch (error) {
      throw upstreamFailure(error);
    }
    if (!found) throw new HttpError(404, 'conversation_not_found', 'No such conversation');
    s.sync.changed(); // the pin shows (and unfolds) at once, from the live label
    s.sync.homeData.soon(); // then the host ranks again
    sendJson(res, 200, { conversationId: threadId, onHome: s.store.isOnHome(threadId) });
  }

  /**
   * `POST /v1/waiting/snooze` `{"ids"}`: Not now for three days, kept by the host (the desktop hides them
   * too). Duplicates are merged, as the host does. The ids go to the host in batches, one after another;
   * each batch that went through leaves the copy at once. When a batch fails the error is answered: the
   * batches before it stay snoozed on the host, and the next home read shows the truth.
   */
  async function snooze(device: DeviceRecord, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson(req);
    const ids = Array.isArray(body.ids) ? body.ids.map((id) => str(id, WAITING_ID_MAX_CHARS)) : [];
    if (!ids.length || ids.length > SNOOZE_MAX_IDS || ids.includes(null))
      throw new HttpError(400, 'bad_request', `ids must be 1 to ${SNOOZE_MAX_IDS} waiting ids of at most ${WAITING_ID_MAX_CHARS} characters`);
    guards.requireNotRevoked(device);
    const wanted = [...new Set(ids as string[])];
    const origin = new URL(s.webBase).origin;
    let snoozedUntil = 0;
    for (let start = 0; start < wanted.length; start += SNOOZE_BATCH) {
      const batch = wanted.slice(start, start + SNOOZE_BATCH);
      try {
        snoozedUntil = await snoozeWaiting(s.upstream, batch, origin);
      } catch (error) {
        throw upstreamFailure(error, false);
      }
      s.sync.homeData.snoozed(batch);
    }
    sendJson(res, 200, { snoozedUntil });
  }

  return { setHome, snooze };
}
