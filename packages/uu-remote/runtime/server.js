import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { buildStandaloneHtml } from './html.js';

const MAX_RPC_BODY_BYTES = 256 * 1024;

function isAllowedLoopbackHost(hostHeader, boundPort) {
  if (typeof hostHeader !== 'string') return false;
  const trimmed = hostHeader.trim().toLowerCase();
  return trimmed === `127.0.0.1:${boundPort}` || trimmed === `localhost:${boundPort}`;
}

function isAllowedLoopbackOrigin(originHeader, boundPort) {
  if (typeof originHeader !== 'string') return false;
  const trimmed = originHeader.trim().toLowerCase();
  return trimmed === `http://127.0.0.1:${boundPort}` || trimmed === `http://localhost:${boundPort}`;
}

function safeTokenEquals(expected, candidate) {
  if (typeof candidate !== 'string') return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(candidate, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function readBoundedJson(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req.iterator({destroyOnReturn:false})) {
    total += chunk.length;
    if (total > MAX_RPC_BODY_BYTES) throw new Error('REQUEST_TOO_LARGE');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks, total).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

export function sendJson(res, status, payload) {
  const bytes = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': bytes.length,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(bytes);
}

export class LoopbackRemoteServer {
  #server = null;
  #sockets = new Set();
  #csrfToken = randomBytes(24).toString('base64url');
  #status = { state: 'stopped', port: null, url: null, error: null };

  constructor(options) {
    this.cssText = options.cssText;
    this.jsText = options.jsText;
    this.getService = options.getService;
    this.log = options.log;
  }

  status() {
    return { ...this.#status };
  }

  markError(error) {
    this.#status = { state: 'error', port: null, url: null, error: String(error) };
  }

  async start(port) {
    await this.stop();
    this.#csrfToken = randomBytes(24).toString('base64url');
    const server = createServer((req, res) => {
      void this.#handle(req, res).catch((err) => {
        this.log?.('warn', 'uu-remote request failed', { error: String(err?.message ?? err) });
        if (!res.headersSent) sendJson(res, 500, { error: '远程工作台内部请求异常' });
        else res.destroy();
      });
    });

    server.on('connection', (socket) => {
      this.#sockets.add(socket);
      socket.on('close', () => this.#sockets.delete(socket));
    });

    await new Promise((resolve, reject) => {
      const onError = (err) => reject(err);
      server.once('error', onError);
      server.listen(port, '127.0.0.1', () => {
        server.off('error', onError);
        resolve();
      });
    });

    const addr = server.address();
    const boundPort = typeof addr === 'object' && addr ? addr.port : port;
    this.#server = server;
    this.#status = {
      state: 'running',
      port: boundPort,
      url: `http://127.0.0.1:${boundPort}/remote`,
      error: null,
    };
    return this.status();
  }

  async stop() {
    const active = this.#server;
    this.#server = null;
    if (!active) {
      this.#status = { state: 'stopped', port: null, url: null, error: null };
      return;
    }
    for (const socket of this.#sockets) socket.destroy();
    this.#sockets.clear();
    await new Promise((resolve) => active.close(() => resolve()));
    this.#status = { state: 'stopped', port: null, url: null, error: null };
  }

  async #handle(req, res) {
    const boundPort = this.#status.port;
    if (!boundPort || !isAllowedLoopbackHost(req.headers.host, boundPort)) {
      sendJson(res, 403, { error: 'Forbidden host' });
      return;
    }

    const url = new URL(req.url ?? '/', `http://127.0.0.1:${boundPort}`);
    const method = (req.method ?? 'GET').toUpperCase();

    if (method === 'GET' && (url.pathname === '/' || url.pathname === '/remote/')) {
      res.writeHead(302, { location: '/remote', 'cache-control': 'no-store' });
      res.end();
      return;
    }

    if (method === 'GET' && url.pathname === '/remote') {
      const html = Buffer.from(buildStandaloneHtml({ csrfToken: this.#csrfToken }), 'utf8');
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-length': html.length,
        'cache-control': 'no-store',
        'x-frame-options': 'SAMEORIGIN',
        'x-content-type-options': 'nosniff',
        'content-security-policy':
          "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'",
      });
      res.end(html);
      return;
    }

    if (method === 'GET' && url.pathname === '/remote/app.css') {
      const bytes = Buffer.from(this.cssText, 'utf8');
      res.writeHead(200, {
        'content-type': 'text/css; charset=utf-8',
        'content-length': bytes.length,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      res.end(bytes);
      return;
    }

    if (method === 'GET' && url.pathname === '/remote/app.js') {
      const bytes = Buffer.from(this.jsText, 'utf8');
      res.writeHead(200, {
        'content-type': 'application/javascript; charset=utf-8',
        'content-length': bytes.length,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      res.end(bytes);
      return;
    }

    if (method === 'GET' && url.pathname.startsWith('/remote/api/avatar/')) {
      const catId = decodeURIComponent(url.pathname.slice('/remote/api/avatar/'.length));
      const service = this.getService();
      const avatar = service ? await service.readAvatar(catId) : null;
      if (!avatar) {
        res.writeHead(404, { 'cache-control': 'no-store' });
        res.end();
        return;
      }
      res.writeHead(200, {
        'content-type': avatar.contentType,
        'content-length': avatar.bytes.length,
        'cache-control': 'private, max-age=600',
        'x-content-type-options': 'nosniff',
      });
      res.end(avatar.bytes);
      return;
    }

    if (method === 'POST' && url.pathname === '/remote/api/rpc') {
      if (
        !isAllowedLoopbackOrigin(req.headers.origin, boundPort) ||
        !safeTokenEquals(this.#csrfToken, req.headers['x-uu-remote-csrf'])
      ) {
        sendJson(res, 403, { error: '远程请求未通过同源安全校验，请刷新页面重试' });
        return;
      }
      const service = this.getService();
      if (!service) {
        sendJson(res, 503, { error: '远程工作台尚未就绪' });
        return;
      }
      let body;
      try {
        body = await readBoundedJson(req);
      } catch (err) {
        sendJson(res, err?.message === 'REQUEST_TOO_LARGE' ? 413 : 400, { error: '无效的请求数据' });
        return;
      }
      try {
        const result = await service.dispatchRpc(body?.op, body?.payload ?? {});
        sendJson(res, 200, { ok: true, result: result ?? null });
      } catch (err) {
        sendJson(res, 400, { error: String(err?.message ?? '远程操作执行失败').slice(0, 400) });
      }
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  }
}
