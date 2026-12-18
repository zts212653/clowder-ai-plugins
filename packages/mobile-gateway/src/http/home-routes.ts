import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DeviceRecord } from '../pairing/devices.js';
import { UpstreamError } from '../upstream/http.js';
import { correctAsk, dismissStale, snoozeWaiting } from '../upstream/reads.js';
import { HttpError, readJson, sendJson, str, upstreamFailure } from './io.js';
import type { RouteServices } from './routes.js';

/** Most waiting ids one Not now may carry: the host's limit per call (the phone sends a longer list in turns). */
const SNOOZE_MAX_IDS = 200;
/** The host's limit for one waiting id. */
const WAITING_ID_MAX_CHARS = 600;
/** The longest reason a 「忽略」 may carry (after trimming). */
const DISMISS_REASON_MAX_CHARS = 500;

/** 1 to SNOOZE_MAX_IDS ids of at most WAITING_ID_MAX_CHARS each, a repeat counting once; else 400. */
function itemIds(value: unknown): string[] {
  const ids = Array.isArray(value) ? value.map((id) => str(id, WAITING_ID_MAX_CHARS)) : [];
  const wanted = [...new Set(ids)];
  if (!wanted.length || wanted.length > SNOOZE_MAX_IDS || wanted.includes(null))
    throw new HttpError(400, 'bad_request', `ids must be 1 to ${SNOOZE_MAX_IDS} ids of at most ${WAITING_ID_MAX_CHARS} characters`);
  return wanted as string[];
}

export interface HomeRouteGuards {
  /** A request body is read after the key check: a revoke may have landed meanwhile. */
  readonly requireNotRevoked: (device: DeviceRecord) => void;
  readonly requireConversation: (id: string) => Promise<void>;
}

/**
 * The routes that change what home shows: pinning a conversation, Not now for waiting items, 「忽略」
 * for stale and quiet ones, and his correction of whether an @ asks anything of him. Each write answers with the gateway's run and the next version of that run, taken once
 * the store reflects the write: every home of the run built before it has a lower version and every one
 * built after it a higher one, so the app knows which homes already show its write.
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
    const version = s.store.nextHomeVersion(); // the store has the asked state for it (and tells Sync)
    s.sync.homeData.soon(); // then the host ranks again
    // The host's toggle by name guarantees the outcome, so the answer is what was asked.
    sendJson(res, 200, { conversationId: threadId, onHome: body.onHome, run: s.store.run, version });
  }

  /** `PUT /v1/conversations/:id/general`: tag this conversation as 「总」 and remove 「总」 from any others. */
  async function setGeneral(threadId: string, device: DeviceRecord, req: IncomingMessage, res: ServerResponse): Promise<void> {
    await readJson(req);
    guards.requireNotRevoked(device);
    await guards.requireConversation(threadId);
    let found: boolean;
    try {
      found = await s.labels.setGeneral(threadId);
    } catch (error) {
      throw upstreamFailure(error);
    }
    if (!found) throw new HttpError(404, 'conversation_not_found', 'No such conversation');
    const version = s.store.nextHomeVersion();
    s.sync.homeData.soon();
    sendJson(res, 200, { conversationId: threadId, run: s.store.run, version });
  }

  /**
   * `POST /v1/waiting/snooze` `{"ids"}`: Not now for three days, kept by the host (the desktop hides them
   * too). A thin pass-through within the host's limits, in one host call; repeats are merged, as the host
   * does. Once the host took them they leave the copy at once.
   */
  async function snooze(device: DeviceRecord, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson(req);
    const forward = itemIds(body.ids);
    guards.requireNotRevoked(device);
    let snoozedUntil: number;
    try {
      snoozedUntil = await snoozeWaiting(s.upstream, forward, new URL(s.webBase).origin);
    } catch (error) {
      throw upstreamFailure(error, false);
    }
    s.sync.homeData.snoozed(forward);
    sendJson(res, 200, { snoozedUntil, run: s.store.run, version: s.store.nextHomeVersion() }); // the ids are out of the copy
  }

  /**
   * `POST /v1/stale/dismiss` `{"ids", "reason"?}`: 「忽略」 for items left waiting a week, and for quiet ones. The host closes
   * them like the inbox's ignore and wakes no cat; one host call, ids as for Not now, the reason trimmed
   * (at most 500 characters) and left out when empty. The answer's `dismissed` is what left the list, as
   * the host gave it (the sent ids when it gave none); those and the sent ids leave the copy at once.
   */
  async function dismiss(device: DeviceRecord, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson(req);
    const ids = itemIds(body.ids);
    if (body.reason !== undefined && typeof body.reason !== 'string') throw new HttpError(400, 'bad_request', 'reason must be a string');
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    if (reason.length > DISMISS_REASON_MAX_CHARS) throw new HttpError(400, 'bad_request', `reason must be at most ${DISMISS_REASON_MAX_CHARS} characters`);
    guards.requireNotRevoked(device);
    let dismissed: string[];
    try {
      dismissed = (await dismissStale(s.upstream, ids, reason || null, new URL(s.webBase).origin)) ?? ids;
    } catch (error) {
      throw upstreamFailure(error, false);
    }
    s.sync.homeData.dismissed([...new Set([...ids, ...dismissed])]);
    sendJson(res, 200, { dismissed, run: s.store.run, version: s.store.nextHomeVersion() }); // all of them are out of the copy
  }

  /**
   * `POST /v1/ask/verdict` `{"id", "needsOwner"}`: his one-tap correction of the status cat's reading of an @
   * (不用我做 / 要我做). The host keeps it over any later reading and wakes no cat. Once it took it, the item
   * moves in the copy at once, unless the copy already shows a correction of his the host wrote at or after
   * this one (another device's, or the desktop's): requests can reach the host and answers come back in any
   * order, so the host's own write time decides. An id the host does not list as an @ is 404.
   */
  async function verdict(device: DeviceRecord, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson(req);
    const id = str(body.id, WAITING_ID_MAX_CHARS);
    if (!id) throw new HttpError(400, 'bad_request', `id must be a waiting id of at most ${WAITING_ID_MAX_CHARS} characters`);
    if (typeof body.needsOwner !== 'boolean') throw new HttpError(400, 'bad_request', 'needsOwner must be true or false');
    guards.requireNotRevoked(device);
    let written: { at: number | null };
    try {
      written = await correctAsk(s.upstream, id, body.needsOwner, new URL(s.webBase).origin);
    } catch (error) {
      if (error instanceof UpstreamError && error.status === 404) throw new HttpError(404, 'ask_not_listed', 'That @ is not listed on home');
      throw upstreamFailure(error, false);
    }
    s.sync.homeData.corrected(id, body.needsOwner, written.at);
    sendJson(res, 200, { id, needsOwner: body.needsOwner, run: s.store.run, version: s.store.nextHomeVersion() }); // it moved in the copy
  }

  return { setHome, setGeneral, snooze, dismiss, verdict };
}
