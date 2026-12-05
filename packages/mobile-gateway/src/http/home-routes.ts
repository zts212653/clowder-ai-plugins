import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DeviceRecord } from '../pairing/devices.js';
import { snoozeWaiting } from '../upstream/reads.js';
import { HttpError, readJson, sendJson, str, upstreamFailure } from './io.js';
import type { RouteServices } from './routes.js';

/** Most waiting ids one Not now may carry: the host's limit per call (the phone sends a longer list in turns). */
const SNOOZE_MAX_IDS = 200;
/** The host's limit for one waiting id. */
const WAITING_ID_MAX_CHARS = 600;

export interface HomeRouteGuards {
  /** A request body is read after the key check: a revoke may have landed meanwhile. */
  readonly requireNotRevoked: (device: DeviceRecord) => void;
  readonly requireConversation: (id: string) => Promise<void>;
}

/**
 * The routes that change what home shows: pinning a conversation, and Not now for waiting items. Each
 * write answers with the gateway's run and the next version of that run, taken once the store reflects
 * the write: every home of the run built before it has a lower version and every one built after it a
 * higher one, so the app knows which homes already show its write.
 */
export function createHomeRoutes(s: RouteServices, guards: HomeRouteGuards) {
  /** `PUT /v1/conversations/:id/home` `{"onHome": boolean}`: one atomic toggle of 「首页」 by name on the host. */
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
    const version = s.store.nextHomeVersion(); // the store has the thread with its new labels (and, read again, their ids)
    s.sync.changed(); // the pin shows (and unfolds) at once, from the live label
    s.sync.homeData.soon(); // then the host ranks again
    // The host's toggle by name guarantees the outcome, so the answer is what was asked.
    sendJson(res, 200, { conversationId: threadId, onHome: body.onHome, run: s.store.run, version });
  }

  /**
   * `POST /v1/waiting/snooze` `{"ids"}`: Not now for three days, kept by the host (the desktop hides them
   * too). A thin pass-through within the host's limits, in one host call; repeats are merged, as the host
   * does. Once the host took them they leave the copy at once.
   */
  async function snooze(device: DeviceRecord, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson(req);
    const ids = Array.isArray(body.ids) ? body.ids.map((id) => str(id, WAITING_ID_MAX_CHARS)) : [];
    const wanted = [...new Set(ids)]; // a repeat counts once
    if (!wanted.length || wanted.length > SNOOZE_MAX_IDS || wanted.includes(null))
      throw new HttpError(400, 'bad_request', `ids must be 1 to ${SNOOZE_MAX_IDS} waiting ids of at most ${WAITING_ID_MAX_CHARS} characters`);
    guards.requireNotRevoked(device);
    const forward = wanted as string[]; // no null left: checked above
    let snoozedUntil: number;
    try {
      snoozedUntil = await snoozeWaiting(s.upstream, forward, new URL(s.webBase).origin);
    } catch (error) {
      throw upstreamFailure(error, false);
    }
    s.sync.homeData.snoozed(forward);
    sendJson(res, 200, { snoozedUntil, run: s.store.run, version: s.store.nextHomeVersion() }); // the ids are out of the copy
  }

  return { setHome, snooze };
}
