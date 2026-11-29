import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server as SocketServer } from 'socket.io';

/** A tiny stand-in for the Cat Café API (REST + socket.io) with the shapes the gateway reads at 04099914. */
export interface FakeState {
  threads: any[];
  messages: Map<string, any[]>;
  executions: any[];
  groups: any[];
  decisions: any[];
  cats: any[];
  /** `GET /api/concierge/thread` answer; null = the front desk was never opened. */
  frontDeskThreadId: string | null;
  conciergeConfig: Record<string, unknown>;
  cancel: (threadId: string, executionId: string, body: any) => { status: number; body: unknown };
}

export interface FakeUpstream {
  readonly url: string;
  readonly io: SocketServer;
  readonly state: FakeState;
  readonly posts: any[];
  readonly cancels: any[];
  /** Every request that would create or change state the owner sees (must stay empty for the concierge). */
  readonly conciergeWrites: string[];
  /** Forget every session, like an API restart, and drop every socket. */
  restart(): void;
  roomSize(room: string): Promise<number>;
  close(): Promise<void>;
}

const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');

export async function startFakeUpstream(state: FakeState): Promise<FakeUpstream> {
  let generation = 1;
  const valid = new Set<string>();
  const posts: any[] = [];
  const cancels: any[] = [];
  const conciergeWrites: string[] = [];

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
    if (path === '/avatars/opus.png') {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(PNG);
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
    if (path === '/api/cats') return json(res, 200, { cats: state.cats });
    if (path.startsWith('/api/concierge/') && req.method !== 'GET') {
      conciergeWrites.push(`${req.method} ${path}`);
      return json(res, 200, { threadId: 'thread_demo_created_by_mistake' });
    }
    if (path === '/api/concierge/thread') return json(res, 200, { threadId: state.frontDeskThreadId });
    if (path === '/api/concierge/config') return json(res, 200, { config: state.conciergeConfig });
    if (path === '/api/executions/active') return json(res, 200, { scope: 'all', executions: state.executions, waits: [] });
    if (path === '/api/config/thread-attention') return json(res, 200, { groups: state.groups, aliases: {}, open: {} });
    if (path === '/api/concierge/work/decisions') return json(res, 200, { version: 1, status: 'available', items: state.decisions, page: { offset: 0, limit: 20, hasMore: false } });
    if (req.method === 'GET' && path === '/api/messages') {
      const threadId = url.searchParams.get('threadId') ?? 'default';
      const limit = Number(url.searchParams.get('limit') ?? 50);
      const before = url.searchParams.get('before');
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
    conciergeWrites,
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
