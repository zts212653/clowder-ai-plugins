import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server as SocketServer } from 'socket.io';

/**
 * A tiny stand-in for the Cat Café API (REST + socket.io) with the shapes the gateway reads at 04099914;
 * thread `bubbleCli`, message `toolEvents` and the composer draft as at 7b7d2eb5ce; the home data as in
 * the cat-cafe F124 data contract v1.
 */
export interface FakeState {
  threads: any[];
  messages: Map<string, any[]>;
  executions: any[];
  groups: any[];
  cats: any[];
  /**
   * The body of `GET /api/home/constellation` (build stars with `hostStar`). Left out: the host's own
   * contract sample (`HOST_SAMPLE`); null: 404, like a host older than the contract. Waiting items
   * snoozed through the fake are left out, as the host does.
   */
  constellation?: any;
  /** Answer `GET /api/home/constellation` with this status instead; 503 is the host's "reader not wired yet". */
  constellationStatus?: number;
  /** Avatar images served by the web as `image/png`, by path (`/avatars/opus.png` is always a tiny PNG). */
  avatars?: Map<string, Buffer>;
  /** Answer `POST /api/home/waiting/snooze` with this status instead of 200 (a function decides per call). */
  snoozeStatus?: number | ((ids: string[]) => number);
  /** The owner's thread labels `{id, name, color, sortOrder, createdBy, createdAt}`; threads carry `labels: string[]`. */
  labels?: any[];
  /** Owner composer drafts by thread: `{revision, text, contentBlocks?, replyTo?, updatedAt}` (a cleared one keeps its revision). */
  drafts?: Map<string, any>;
  /** Answer every composer-draft request with this status instead (for example 404 on an older host, or 503). */
  draftStatus?: number;
  /** Runs before a draft PUT/DELETE is applied: a test can type on "another device" in between. */
  beforeDraftWrite?: (threadId: string) => void;
  cancel: (threadId: string, executionId: string, body: any) => { status: number; body: unknown };
}

export interface FakeUpstream {
  readonly url: string;
  readonly io: SocketServer;
  readonly state: FakeState;
  readonly posts: any[];
  readonly cancels: any[];
  /** `POST /api/labels` bodies (with the CSRF header the gateway sent). */
  readonly labelWrites: any[];
  /** `PATCH /api/threads/:id` bodies (with the CSRF header the gateway sent). */
  readonly threadPatches: any[];
  /** `PUT`/`DELETE /api/threads/:id/composer-draft` requests `{method, threadId, body, csrf, status}`. */
  readonly draftWrites: any[];
  /** `GET /api/messages` reads `{threadId, limit, before}`. */
  readonly messageReads: Array<{ threadId: string; limit: number; before: string | null }>;
  /** Every write to /api/concierge/* (the gateway must never create the concierge conversation). */
  readonly conciergeWrites: string[];
  /** `GET /api/home/constellation` query strings, one per read. */
  readonly constellationReads: string[];
  /** `POST /api/home/waiting/snooze` requests `{body, csrf, origin, status}`. */
  readonly snoozes: any[];
  /** Forget every session, like an API restart, and drop every socket. */
  restart(): void;
  roomSize(room: string): Promise<number>;
  close(): Promise<void>;
}

/**
 * The host's synthetic contract sample (cat-cafe `packages/api/test/fixtures/f124-home-constellation-v1.json`,
 * copied unchanged): 14 stars over threads `fixture-thread-1` … `-14`, every `why` kind, a pinned star
 * with no status and no owner time, running moons, one mention and one approval.
 */
export const HOST_SAMPLE = JSON.parse(readFileSync(new URL('./f124-home-constellation-v1.json', import.meta.url), 'utf8'));

/** As the host's local-write guard: a write must name a loopback `Origin`. */
function loopbackOrigin(value: unknown): boolean {
  try {
    return typeof value === 'string' && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(value).hostname);
  } catch {
    return false;
  }
}

/** Three days, as the host snoozes. */
export const SNOOZE_MS = 3 * 24 * 60 * 60_000;

/**
 * One host star (contract v1); everything not given is a
 * plain star nobody is waiting in.
 */
export function hostStar(threadId: string, rank: number, extra: Record<string, unknown> & { ownerLastAt?: number | null } = {}) {
  const { ownerLastAt = null, ...rest } = extra;
  return {
    threadId,
    rank,
    score: 100 - rank,
    name: `示例星 ${rank}`,
    nameSource: 'status-cat',
    leadCatId: null,
    pinned: false,
    ownerLastAt,
    lastActiveAt: 1_795_000_000_000,
    runningCount: 0,
    waiting: null,
    why: [],
    status: null,
    kids: [],
    ...rest,
  };
}

const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');

export async function startFakeUpstream(state: FakeState): Promise<FakeUpstream> {
  let generation = 1;
  const valid = new Set<string>();
  const posts: any[] = [];
  const cancels: any[] = [];
  const labelWrites: any[] = [];
  const threadPatches: any[] = [];
  const draftWrites: any[] = [];
  const messageReads: Array<{ threadId: string; limit: number; before: string | null }> = [];
  const conciergeWrites: string[] = [];
  const constellationReads: string[] = [];
  const snoozes: any[] = [];
  const snoozed = new Set<string>();
  if (state.constellation === undefined) state.constellation = structuredClone(HOST_SAMPLE);
  const labels = () => (state.labels ??= []);
  const drafts = () => (state.drafts ??= new Map());
  // As the host: the store keeps companion metadata out of the HTTP shape; the owner sees the rest.
  const publicDraft = (threadId: string, d: any) => (d ? { version: 1, ownerUserId: 'default-user', threadId, ...structuredClone(d) } : null);
  const DRAFT_KEYS = new Set(['expectedRevision', 'text', 'contentBlocks', 'replyTo']);

  const tokenOf = (req: IncomingMessage) => /cat_cafe_session=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
  const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  };
  const read = async (req: IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://fake');
    const path = url.pathname;
    const avatar = path === '/avatars/opus.png' ? PNG : state.avatars?.get(path);
    if (avatar) {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(avatar);
      return;
    }
    if (path === '/api/session') {
      const token = tokenOf(req);
      if (token && valid.has(token)) return json(res, 200, { userId: 'default-user', csrfToken: `csrf-${token}` });
      const fresh = `tok${generation}-${valid.size + 1}`;
      valid.add(fresh);
      return json(res, 200, { userId: 'default-user', csrfToken: `csrf-${fresh}` }, { 'set-cookie': `cat_cafe_session=${fresh}; Path=/; HttpOnly; SameSite=Strict` });
    }
    const token = tokenOf(req);
    if (!token || !valid.has(token)) return json(res, 401, { error: 'Identity required' });
    if (req.method === 'GET' && path === '/api/threads') return json(res, 200, { threads: state.threads });
    const single = path.match(/^\/api\/threads\/([^/]+)$/);
    if (req.method === 'GET' && single) {
      const t = state.threads.find((x) => x.id === decodeURIComponent(single[1]!));
      return t ? json(res, 200, t) : json(res, 404, { error: 'Thread not found' });
    }
    if (req.method === 'PATCH' && single) {
      // As the host: `labels` replaces the whole set, ids are checked against the owner's labels (04099914);
      // `bubbleCli` is one of global/expanded/collapsed (7b7d2eb5ce); at least one field.
      const body = await read(req);
      threadPatches.push({ threadId: decodeURIComponent(single[1]!), body, csrf: req.headers['x-csrf-token'] });
      const t = state.threads.find((x) => x.id === decodeURIComponent(single[1]!));
      if (!t) return json(res, 404, { error: 'Thread not found' });
      const next = body.labels;
      const view = body.bubbleCli;
      if (next === undefined && view === undefined) return json(res, 400, { error: 'Invalid request body' });
      if (view !== undefined && !['global', 'expanded', 'collapsed'].includes(view)) return json(res, 400, { error: 'Invalid request body' });
      if (next !== undefined) {
        if (!Array.isArray(next) || next.length > 20 || next.some((id: unknown) => typeof id !== 'string'))
          return json(res, 400, { error: 'Invalid request body' });
        const invalid = next.filter((id: string) => !labels().some((l) => l.id === id));
        if (invalid.length) return json(res, 400, { error: 'Invalid label IDs', invalidIds: invalid });
        t.labels = [...next];
      }
      if (view !== undefined) t.bubbleCli = view;
      return json(res, 200, t);
    }
    const draftPath = path.match(/^\/api\/threads\/([^/]+)\/composer-draft$/);
    if (draftPath) {
      // As the host at 7b7d2eb5ce: revisioned compare-and-set; PUT replaces the whole draft (strict body); DELETE clears the text.
      const threadId = decodeURIComponent(draftPath[1]!);
      if (state.draftStatus) return json(res, state.draftStatus, { error: 'unavailable' });
      const current = drafts().get(threadId);
      const actualRevision = current?.revision ?? 0;
      if (req.method === 'GET') return json(res, 200, { draft: publicDraft(threadId, current), revision: actualRevision });
      const body = await read(req);
      const write = { method: req.method, threadId, body, csrf: req.headers['x-csrf-token'], status: 200 };
      draftWrites.push(write);
      const answer = (status: number, out: unknown) => {
        write.status = status;
        return json(res, status, out);
      };
      if (!Number.isInteger(body.expectedRevision) || body.expectedRevision < 0) return answer(400, { error: 'Invalid request body' });
      if (req.method === 'PUT' && (typeof body.text !== 'string' || Object.keys(body).some((k) => !DRAFT_KEYS.has(k))))
        return answer(400, { error: 'Invalid request body' });
      state.beforeDraftWrite?.(threadId);
      const revisionNow = drafts().get(threadId)?.revision ?? 0;
      if (revisionNow !== body.expectedRevision) return answer(409, { code: 'DRAFT_REVISION_MISMATCH', actualRevision: revisionNow });
      if (req.method === 'PUT') {
        const draft = {
          revision: revisionNow + 1,
          text: body.text,
          ...(body.contentBlocks ? { contentBlocks: body.contentBlocks } : {}),
          ...(body.replyTo ? { replyTo: body.replyTo } : {}),
          updatedAt: Date.now(),
        };
        drafts().set(threadId, draft);
        return answer(200, { draft: publicDraft(threadId, draft) });
      }
      if (req.method === 'DELETE') {
        drafts().set(threadId, { revision: revisionNow + 1, text: '', updatedAt: Date.now() });
        return answer(200, { cleared: true, revision: revisionNow + 1 });
      }
      return answer(404, { error: 'not found' });
    }
    if (req.method === 'GET' && path === '/api/labels') return json(res, 200, labels());
    if (req.method === 'POST' && path === '/api/labels') {
      const body = await read(req);
      labelWrites.push({ body, csrf: req.headers['x-csrf-token'] });
      if (typeof body.name !== 'string' || !body.name.trim() || !/^#[0-9a-fA-F]{6}$/.test(body.color ?? '')) return json(res, 400, { error: 'Invalid request body' });
      const label = { id: `lbl_demo_new${labelWrites.length}`, name: body.name.trim(), color: body.color, sortOrder: 0, createdBy: 'default-user', createdAt: Date.now() };
      labels().push(label);
      return json(res, 201, label);
    }
    if (path === '/api/cats') return json(res, 200, { cats: state.cats });
    if (path.startsWith('/api/concierge/') && req.method !== 'GET') {
      conciergeWrites.push(`${req.method} ${path}`);
      return json(res, 200, { threadId: 'thread_demo_created_by_mistake' });
    }
    if (path === '/api/executions/active') return json(res, 200, { scope: 'all', executions: state.executions, waits: [] });
    if (path === '/api/config/thread-attention') return json(res, 200, { groups: state.groups, aliases: {}, open: {} });
    if (req.method === 'GET' && path === '/api/home/constellation') {
      constellationReads.push(url.search);
      const status = state.constellationStatus;
      if (status) return json(res, status, { error: status === 503 ? 'HOME_CONSTELLATION_NOT_READY' : 'unavailable' });
      const body = state.constellation;
      if (body === null) return json(res, 404, { error: 'not found' });
      return json(res, 200, Array.isArray(body?.waiting) ? { ...body, waiting: body.waiting.filter((w: any) => !snoozed.has(w?.id)) } : body);
    }
    if (req.method === 'POST' && path === '/api/home/waiting/snooze') {
      const body = await read(req);
      const origin = req.headers.origin;
      const wanted = state.snoozeStatus;
      const status = !loopbackOrigin(origin) ? 403 : typeof wanted === 'function' ? wanted(body.ids ?? []) : (wanted ?? 200);
      snoozes.push({ body, csrf: req.headers['x-csrf-token'], origin, status });
      if (status === 403) return json(res, 403, { error: 'Plugin write endpoint requires direct localhost Hub access' });
      if (status !== 200) return json(res, status, { error: 'unavailable' });
      for (const id of body.ids ?? []) snoozed.add(id);
      return json(res, 200, { snoozedUntil: Date.now() + SNOOZE_MS });
    }
    if (req.method === 'GET' && path === '/api/messages') {
      const threadId = url.searchParams.get('threadId') ?? 'default';
      const limit = Number(url.searchParams.get('limit') ?? 50);
      const before = url.searchParams.get('before');
      messageReads.push({ threadId, limit, before });
      let list = [...(state.messages.get(threadId) ?? [])].sort((a, b) => a.timestamp - b.timestamp);
      if (before) {
        const ts = Number(before.split(':')[0]);
        list = list.filter((m) => m.timestamp < ts);
      }
      const page = list.slice(Math.max(0, list.length - limit));
      return json(res, 200, { messages: page, hasMore: list.length > page.length, historyPageCursor: page[0] ? `${page[0].timestamp}:${page[0].id}` : null });
    }
    if (req.method === 'POST' && path === '/api/messages') {
      const body = await read(req);
      posts.push({ body, csrf: req.headers['x-csrf-token'] });
      const list = state.messages.get(body.threadId) ?? [];
      let message = list.find((m) => m.clientMessageId === body.idempotencyKey);
      if (!message) {
        const at = Date.now();
        message = {
          id: `${String(at).padStart(16, '0')}-000001-${posts.length.toString(16).padStart(8, '0')}`,
          type: 'user',
          from: { kind: 'user', userId: 'default-user' },
          catId: null,
          content: body.content,
          timestamp: at,
          clientMessageId: body.idempotencyKey,
        };
        list.push(message);
        state.messages.set(body.threadId, list);
      }
      return json(res, 202, { status: 'queued', merged: false, userMessageId: message.id });
    }
    const cancel = path.match(/^\/api\/threads\/([^/]+)\/executions\/live\/([^/]+)\/cancel$/);
    if (req.method === 'POST' && cancel) {
      const body = await read(req);
      cancels.push({ threadId: cancel[1], executionId: cancel[2], body });
      const r = state.cancel(decodeURIComponent(cancel[1]!), decodeURIComponent(cancel[2]!), body);
      return json(res, r.status, r.body);
    }
    json(res, 404, { error: 'not found' });
  });

  const io = new SocketServer(server, { transports: ['websocket'] });
  io.on('connection', (socket) => {
    const token = /cat_cafe_session=([^;]+)/.exec(socket.handshake.headers.cookie ?? '')?.[1];
    if (!token || !valid.has(token)) socket.data.anonymous = true;
    socket.on('join_room', (room: string, ack?: (r: unknown) => void) => {
      void socket.join(room);
      ack?.({ ok: true, room });
    });
    socket.on('leave_room', (room: string) => void socket.leave(room));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    io,
    state,
    posts,
    cancels,
    labelWrites,
    threadPatches,
    draftWrites,
    messageReads,
    conciergeWrites,
    constellationReads,
    snoozes,
    restart() {
      generation++;
      valid.clear();
      io.disconnectSockets(true);
    },
    async roomSize(room) {
      return (await io.in(room).fetchSockets()).filter((s) => !s.data.anonymous).length;
    },
    async close() {
      io.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
