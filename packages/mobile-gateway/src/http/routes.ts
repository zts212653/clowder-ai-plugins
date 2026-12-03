import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  CONVERSATION_PAGE,
  MESSAGES_PAGE_DEFAULT,
  MESSAGES_PAGE_MAX,
  PAIR_FAILURES_PER_MINUTE,
} from '../constants.js';
import { cursorFor, mapMessage } from '../model/messages.js';
import type { Message } from '../model/protocol.js';
import { PairingRejected, type DeviceRecord, type DeviceRegistry } from '../pairing/devices.js';
import type { SseHub } from '../sse/hub.js';
import type { HomeLabelKeeper } from '../state/home-label-keeper.js';
import type { Logger } from '../state/schedule.js';
import type { GatewayStore } from '../state/store.js';
import type { Sync } from '../state/sync.js';
import { UpstreamError, type UpstreamClient } from '../upstream/http.js';
import { readMessages, type MessagePage } from '../upstream/reads.js';
import { bearer, HttpError, readJson, sendError, sendJson } from './io.js';

export interface RouteServices {
  readonly sync: Sync;
  readonly store: GatewayStore;
  readonly upstream: UpstreamClient;
  readonly hub: SseHub;
  readonly homeLabel: HomeLabelKeeper;
  readonly devices: DeviceRegistry;
  /** deviceId → the conversation that device has open. */
  readonly focus: Map<string, string | null>;
  readonly ownerName: () => Promise<string>;
  readonly webBase: string;
  readonly log: Logger;
  readonly now: () => number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SENT_MEMORY = 2000;
const AVATAR_TTL_MS = 10 * 60_000;
const AVATAR_MAX_BYTES = 2 * 1024 * 1024;
const READY_WAIT_MS = 15_000;

function str(value: unknown, max = 500): string | null {
  return typeof value === 'string' && value.trim() && value.length <= max ? value : null;
}

function upstreamFailure(error: unknown): HttpError {
  if (error instanceof UpstreamError) {
    if (error.status === 404) return new HttpError(404, 'conversation_not_found', 'No such conversation');
    return new HttpError(502, 'upstream_error', `Cat Café answered ${error.status}`);
  }
  return new HttpError(503, 'upstream_unavailable', 'Cat Café is not reachable on this Mac right now');
}

export function createRoutes(s: RouteServices) {
  const pairFailures: number[] = [];
  const sent = new Map<string, { threadId: string; result: Promise<{ messageId: string }> }>();
  const avatars = new Map<string, { at: number; type: string; body: Buffer }>();

  async function requireDevice(req: IncomingMessage): Promise<DeviceRecord> {
    const key = bearer(req);
    const device = key ? await s.devices.authenticate(key) : null;
    if (!device) throw new HttpError(401, 'device_unknown', 'This device is not paired (or was removed); pair again');
    return device;
  }

  function requireNotRevoked(device: DeviceRecord): void {
    if (s.devices.isRevoked(device.deviceId)) throw new HttpError(401, 'device_unknown', 'This device is not paired (or was removed); pair again');
  }

  async function requireConversation(id: string): Promise<void> {
    let known: boolean;
    try {
      known = await s.sync.loadThread(id);
    } catch (error) {
      throw upstreamFailure(error);
    }
    if (!known) throw new HttpError(404, 'conversation_not_found', 'No such conversation');
  }

  async function history(threadId: string, limit: number, before?: string): Promise<{ messages: Message[]; hasMore: boolean }> {
    let res: MessagePage;
    try {
      res = await readMessages(s.upstream, threadId, limit, before);
    } catch (error) {
      throw upstreamFailure(error);
    }
    const upstream = res.messages;
    s.store.ingest(threadId, upstream);
    const messages = upstream
      .filter((m) => m.lifecycle?.status !== 'processing' || (m.content ?? '').trim())
      .map((m) => mapMessage(m, threadId, s.store.catNames))
      .filter((m): m is Message => m !== null);
    return { messages, hasMore: Boolean(res.hasMore) };
  }

  async function pair(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const now = s.now();
    while (pairFailures.length && now - pairFailures[0]! > 60_000) pairFailures.shift();
    if (pairFailures.length >= PAIR_FAILURES_PER_MINUTE) throw new HttpError(429, 'too_many_attempts', 'Too many pairing attempts; wait a minute');
    const body = await readJson(req);
    const code = str(body.code, 200);
    const deviceName = str(body.deviceName, 100);
    const platform = body.platform === 'ios' || body.platform === 'watchos' ? body.platform : null;
    if (!code || !deviceName || !platform) throw new HttpError(400, 'bad_request', 'code, deviceName and platform (ios | watchos) are required');
    try {
      const { device, deviceKey } = await s.devices.pair({ code, deviceName: deviceName.trim(), platform });
      sendJson(res, 200, { deviceId: device.deviceId, deviceKey, ownerName: await s.ownerName() });
    } catch (error) {
      if (error instanceof PairingRejected) {
        pairFailures.push(now);
        throw new HttpError(401, error.code, error.message);
      }
      throw error;
    }
  }

  async function sendMessage(threadId: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson(req);
    const rawClientId = str(body.clientId, 64);
    const text = typeof body.text === 'string' ? body.text : '';
    if (!rawClientId || !UUID.test(rawClientId)) throw new HttpError(400, 'bad_request', 'clientId must be a UUID');
    if (!text.trim()) throw new HttpError(400, 'bad_request', 'text is empty');
    // A UUID compared case-insensitively: normalized once here, so the upstream idempotency key, the
    // dedupe map, the 202 body and the echoed message all carry the same lowercase id.
    const clientId = rawClientId.toLowerCase();
    const previous = sent.get(clientId);
    if (previous && previous.threadId !== threadId) throw new HttpError(409, 'client_id_conflict', 'This clientId was used for another conversation');
    let entry = previous;
    if (!entry) {
      await requireConversation(threadId);
      const result = (async () => {
        let response: { status: number; body: unknown };
        try {
          response = await s.upstream.send('POST', '/api/messages', { content: text, threadId, idempotencyKey: clientId });
        } catch (error) {
          throw upstreamFailure(error);
        }
        const b = (response.body ?? {}) as { userMessageId?: string; code?: string };
        if (response.status === 202 || response.status === 200) {
          if (!b.userMessageId) throw new HttpError(502, 'upstream_error', 'Cat Café accepted the message without an id');
          s.sync.ownerSent(threadId, b.userMessageId, clientId, text, s.now());
          return { messageId: b.userMessageId };
        }
        if (response.status === 429) throw new HttpError(429, 'queue_full', 'The conversation queue is full; try again shortly');
        if (b.code === 'THREAD_NOT_FOUND') throw new HttpError(404, 'conversation_not_found', 'No such conversation');
        if (b.code === 'THREAD_DELETING') throw new HttpError(409, 'conversation_deleting', 'This conversation is being deleted');
        throw new HttpError(502, 'upstream_error', `Cat Café answered ${response.status}`);
      })();
      entry = { threadId, result };
      sent.set(clientId, entry);
      if (sent.size > SENT_MEMORY) sent.delete(sent.keys().next().value!);
      // A failed send may be retried with the same clientId; the API's idempotency key keeps it single.
      result.catch(() => {
        if (sent.get(clientId) === entry) sent.delete(clientId);
      });
    }
    const { messageId } = await entry.result;
    sendJson(res, 202, { clientId, messageId });
  }

  async function stop(threadId: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson(req);
    const executionId = str(body.executionId, 300);
    const invocationId = str(body.invocationId, 300);
    if (!executionId || !invocationId) throw new HttpError(400, 'bad_request', 'executionId and invocationId are required');
    let execution = s.store.executions.get(executionId);
    if (!execution) {
      await s.sync.refreshExecutionsNow().catch(() => {});
      execution = s.store.executions.get(executionId);
    }
    const catId =
      execution?.threadId === threadId
        ? execution.catId
        : [...(s.store.activity.get(threadId) ?? [])].find(([, a]) => a.executionId === executionId)?.[0];
    if (!catId) throw new HttpError(409, 'execution_not_active', 'That run has already finished');
    let response: { status: number; body: unknown };
    try {
      response = await s.upstream.send(
        'POST',
        `/api/threads/${encodeURIComponent(threadId)}/executions/live/${encodeURIComponent(executionId)}/cancel`,
        { catId, expectedInvocationId: invocationId },
      );
    } catch (error) {
      throw upstreamFailure(error);
    }
    const b = (response.body ?? {}) as { code?: string; cancelled?: boolean };
    if (response.status === 409 && b.code === 'EXECUTION_REPLACED') throw new HttpError(409, 'execution_replaced', 'It has already started a new round');
    if (response.status === 409) throw new HttpError(409, 'execution_not_active', 'That run has already finished');
    if (response.status === 503) throw new HttpError(503, 'stop_unavailable', 'Stopping is unavailable right now; try again');
    if (response.status === 404) throw new HttpError(404, 'conversation_not_found', 'No such conversation');
    if (response.status !== 200) throw new HttpError(502, 'upstream_error', `Cat Café answered ${response.status}`);
    if (b.cancelled === false) throw new HttpError(409, 'execution_not_active', 'That run has already finished');
    void s.sync.refreshExecutionsNow().catch(() => {});
    sendJson(res, 200, {});
  }

  /** `PUT /v1/conversations/:id/home` `{"onHome": boolean}`: add or remove only the home label. */
  async function setHome(threadId: string, device: DeviceRecord, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson(req);
    if (typeof body.onHome !== 'boolean') throw new HttpError(400, 'bad_request', 'onHome must be true or false');
    // The body was read after the key check: a revoke may have landed meanwhile.
    requireNotRevoked(device);
    await requireConversation(threadId);
    let found: boolean;
    try {
      found = await s.homeLabel.setOnHome(threadId, body.onHome);
    } catch (error) {
      throw upstreamFailure(error);
    }
    if (!found) throw new HttpError(404, 'conversation_not_found', 'No such conversation');
    s.sync.changed();
    sendJson(res, 200, { conversationId: threadId, onHome: s.store.isOnHome(threadId) });
  }

  async function avatar(catId: string, res: ServerResponse): Promise<void> {
    const cached = avatars.get(catId);
    let entry = cached && s.now() - cached.at < AVATAR_TTL_MS ? cached : undefined;
    if (!entry) {
      const path = s.store.cats.get(catId)?.avatar;
      if (!path || !path.startsWith('/') || path.startsWith('//')) throw new HttpError(404, 'avatar_not_found', 'No avatar for this cat');
      const fromApi = path.startsWith('/api/') || path.startsWith('/uploads/');
      const session = fromApi ? await s.upstream.session().catch(() => null) : null;
      const upstream = await s.upstream
        .raw('GET', path, { ...(fromApi ? {} : { base: s.webBase }), headers: { accept: 'image/*', ...(session ? { cookie: session.cookie } : {}) } })
        .catch(() => null);
      const type = String(upstream?.headers['content-type'] ?? '');
      if (!upstream || upstream.status !== 200 || !type.startsWith('image/') || upstream.body.length > AVATAR_MAX_BYTES)
        throw new HttpError(404, 'avatar_not_found', 'No avatar for this cat');
      entry = { at: s.now(), type, body: upstream.body };
      avatars.set(catId, entry);
    }
    res.writeHead(200, { 'content-type': entry.type, 'content-length': entry.body.length, 'cache-control': 'private, max-age=3600' });
    res.end(entry.body);
  }

  async function ready(): Promise<void> {
    if (!(await s.sync.whenReady(READY_WAIT_MS))) throw new HttpError(503, 'warming_up', 'The gateway is still reading Cat Café; try again shortly');
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'https://gateway.local');
    const method = req.method ?? 'GET';
    const path = url.pathname.replace(/\/+$/, '') || '/';
    if (method === 'POST' && path === '/v1/pair') return pair(req, res);

    const device = await requireDevice(req);
    if (method === 'GET' && path === '/v1/events') {
      const last = req.headers['last-event-id'];
      // No await between this check and attach: a revoke cannot slip in and leave a stream open.
      requireNotRevoked(device);
      s.hub.attach(res, device.deviceId, typeof last === 'string' ? last : undefined);
      return;
    }
    if (method === 'POST' && path === '/v1/focus') {
      const body = await readJson(req);
      const conversationId = body.conversationId === null || body.conversationId === undefined ? null : str(body.conversationId, 300);
      if (body.conversationId !== null && body.conversationId !== undefined && !conversationId)
        throw new HttpError(400, 'bad_request', 'conversationId must be a string or null');
      // The body was read after the key check: a revoke may have landed meanwhile.
      requireNotRevoked(device);
      s.focus.set(device.deviceId, conversationId);
      s.sync.focusChanged();
      return sendJson(res, 200, {});
    }
    const avatarMatch = path.match(/^\/v1\/avatars\/([^/]+)$/);
    if (method === 'GET' && avatarMatch) return avatar(decodeURIComponent(avatarMatch[1]!), res);

    await ready();
    if (method === 'GET' && path === '/v1/home') return sendJson(res, 200, s.sync.presenter().home());
    if (method === 'GET' && path === '/v1/conversations') {
      if ((url.searchParams.get('scope') ?? 'all') !== 'all') throw new HttpError(400, 'bad_request', 'Only scope=all is supported');
      return sendJson(res, 200, s.sync.presenter().all(url.searchParams.get('cursor') ?? undefined));
    }
    const groupMatch = path.match(/^\/v1\/groups\/([^/]+)$/);
    if (method === 'GET' && groupMatch) {
      const id = decodeURIComponent(groupMatch[1]!).replace(/^group:/, '');
      const body = s.sync.presenter().group(id);
      if (!body) throw new HttpError(404, 'group_not_found', 'No such group');
      return sendJson(res, 200, body);
    }
    const conv = path.match(/^\/v1\/conversations\/([^/]+)(\/(messages|stop|children|home))?$/);
    if (!conv) throw new HttpError(404, 'not_found', 'No such endpoint');
    const threadId = decodeURIComponent(conv[1]!);
    const sub = conv[3];
    if (method === 'GET' && !sub) {
      await requireConversation(threadId);
      const page = await history(threadId, CONVERSATION_PAGE);
      const presenter = s.sync.presenter();
      const children = presenter.children(threadId);
      return sendJson(res, 200, {
        conversation: presenter.conversation(threadId),
        children: { total: children.total, running: children.running },
        hasMore: page.hasMore,
        messages: page.messages,
      });
    }
    if (method === 'GET' && sub === 'messages') {
      await requireConversation(threadId);
      const limit = Math.min(MESSAGES_PAGE_MAX, Math.max(1, Number(url.searchParams.get('limit')) || MESSAGES_PAGE_DEFAULT));
      const beforeId = url.searchParams.get('before');
      const before = beforeId ? (s.store.cursorOf(threadId, beforeId) ?? cursorFor(beforeId)) : undefined;
      if (beforeId && !before) throw new HttpError(400, 'bad_cursor', 'Unknown message id for before');
      return sendJson(res, 200, await history(threadId, limit, before ?? undefined));
    }
    if (method === 'POST' && sub === 'messages') return sendMessage(threadId, req, res);
    if (method === 'POST' && sub === 'stop') return stop(threadId, req, res);
    if (method === 'PUT' && sub === 'home') return setHome(threadId, device, req, res);
    if (method === 'GET' && sub === 'children') {
      await requireConversation(threadId);
      return sendJson(res, 200, s.sync.presenter().children(threadId));
    }
    throw new HttpError(405, 'method_not_allowed', 'Method not allowed');
  }

  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      await route(req, res);
    } catch (error) {
      if (error instanceof HttpError) return sendError(res, error.status, error.code, error.message);
      s.log('warn', 'mobile gateway: request failed', { path: req.url?.split('?')[0], error: String(error) });
      sendError(res, 500, 'internal_error', 'The gateway hit an unexpected error');
    }
  };
}
