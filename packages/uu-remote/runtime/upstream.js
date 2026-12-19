import { Agent, request as httpRequest } from 'node:http';

const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const DEFAULT_PROBE_PORTS = [3004, 3002, 3012];

export class UpstreamHttpError extends Error {
  constructor(status, body, message) {
    super(message);
    this.name = 'UpstreamHttpError';
    this.status = status;
    this.body = body;
  }
}

function loopbackOriginFromEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || !endpoint.trim()) return null;
  try {
    const parsed = new URL(endpoint);
    if (parsed.protocol !== 'http:') return null;
    if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') return null;
    if (!parsed.port) return null;
    return `http://127.0.0.1:${parsed.port}`;
  } catch {
    return null;
  }
}

function envApiOrigin() {
  const raw = process.env.API_SERVER_PORT ?? process.env.PORT;
  const port = Number.parseInt(String(raw ?? ''), 10);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? `http://127.0.0.1:${port}` : null;
}

function envWebOrigin() {
  const raw = process.env.FRONTEND_PORT ?? process.env.WEB_PORT;
  const port = Number.parseInt(String(raw ?? ''), 10);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? `http://127.0.0.1:${port}` : null;
}

export class UpstreamClient {
  #explicitBase;
  #explicitWebBase;
  #externalEndpoint;
  #resolvedBase = null;
  #resolvedWebBase = null;
  #agent = new Agent({ keepAlive: true, maxSockets: 8 });
  #timeoutMs;
  #session = null;
  #pendingSession = null;

  constructor(options = {}) {
    this.#explicitBase = options.baseUrl ?? null;
    this.#explicitWebBase = options.webBaseUrl ?? null;
    this.#externalEndpoint = options.externalEndpoint ?? null;
    this.#timeoutMs = options.timeoutMs ?? 25_000;
  }

  close() {
    this.#agent.destroy();
  }

  async resolveWebOrigin() {
    if (this.#explicitWebBase) return this.#explicitWebBase;
    if (this.#explicitBase) return this.#explicitBase;
    if (this.#resolvedWebBase) return this.#resolvedWebBase;
    const fromEnv = envWebOrigin();
    if (fromEnv) {
      this.#resolvedWebBase = fromEnv;
      return fromEnv;
    }
    const apiBase = await this.resolveBaseUrl();
    const apiPort = Number.parseInt(new URL(apiBase).port, 10);
    if (Number.isInteger(apiPort) && apiPort > 1024) {
      const sibling = `http://127.0.0.1:${apiPort - 1}`;
      this.#resolvedWebBase = sibling;
      return sibling;
    }
    return 'http://127.0.0.1:3003';
  }

  async resolveBaseUrl() {
    if (this.#explicitBase) return this.#explicitBase;
    if (this.#resolvedBase) return this.#resolvedBase;
    const fromExternal = loopbackOriginFromEndpoint(this.#externalEndpoint);
    if (fromExternal) {
      this.#resolvedBase = fromExternal;
      return fromExternal;
    }
    const fromEnv = envApiOrigin();
    if (fromEnv) {
      this.#resolvedBase = fromEnv;
      return fromEnv;
    }
    for (const port of DEFAULT_PROBE_PORTS) {
      const candidate = `http://127.0.0.1:${port}`;
      const ok = await this.raw('GET', '/api/session', { base: candidate, timeoutMs: 1500 })
        .then((res) => res.status === 200)
        .catch(() => false);
      if (ok) {
        this.#resolvedBase = candidate;
        return candidate;
      }
    }
    return 'http://127.0.0.1:3004';
  }

  async raw(method, path, init = {}) {
    const base = init.base ?? (await this.resolveBaseUrl());
    const url = new URL(path, base);
    const timeout = init.timeoutMs ?? this.#timeoutMs;
    return new Promise((resolve, reject) => {
      const req = httpRequest(
        url,
        {
          method,
          agent: this.#agent,
          headers: { accept: 'application/json', ...(init.headers ?? {}) },
          timeout,
        },
        (res) => {
          const chunks = [];
          let total = 0;
          res.on('data', (chunk) => {
            total += chunk.length;
            if (total > MAX_RESPONSE_BYTES) {
              req.destroy(new Error('Upstream response exceeded byte limit'));
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks, total),
            });
          });
          res.on('error', reject);
        },
      );
      req.on('timeout', () => req.destroy(new Error(`Upstream ${method} ${url.pathname} timed out`)));
      req.on('error', reject);
      req.end(init.body);
    });
  }

  async session(force = false) {
    if (this.#session && !force) return this.#session;
    if (!this.#pendingSession) {
      this.#pendingSession = this.#establishSession().finally(() => {
        this.#pendingSession = null;
      });
    }
    return this.#pendingSession;
  }

  async #establishSession() {
    const previous = this.#session;
    const res = await this.raw('GET', '/api/session', {
      headers: previous ? { cookie: previous.cookie } : {},
    });
    if (res.status !== 200) {
      throw new UpstreamHttpError(res.status, null, `本机 Clowder 会话握手失败 (${res.status})`);
    }
    const parsed = JSON.parse(res.body.toString('utf8') || '{}');
    const setCookie = res.headers['set-cookie'];
    const freshCookies = (Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [])
      .map((entry) => String(entry).split(';')[0].trim())
      .filter((entry) => entry.includes('='));
    const cookie = freshCookies.length > 0 ? freshCookies.join('; ') : previous?.cookie;
    if (!cookie || typeof parsed.userId !== 'string') {
      throw new UpstreamHttpError(res.status, parsed, '本机 Clowder 会话未返回有效凭据');
    }
    const session = {
      cookie,
      userId: parsed.userId,
      csrfToken: typeof parsed.csrfToken === 'string' ? parsed.csrfToken : null,
    };
    this.#session = session;
    return session;
  }

  async request(method, path, body, retry = true) {
    const session = await this.session();
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf8');
    // Host capability writes require a trusted loopback Origin as well as the
    // local session/CSRF pair. This client is not a browser, so set it here.
    const origin = new URL(await this.resolveBaseUrl()).origin;
    const res = await this.raw(method, path, {
      headers: {
        cookie: session.cookie,
        ...(method !== 'GET' ? { origin } : {}),
        ...(payload ? { 'content-type': 'application/json' } : {}),
        ...(session.csrfToken && method !== 'GET' ? { 'x-csrf-token': session.csrfToken } : {}),
      },
      ...(payload ? { body: payload } : {}),
    });
    if (res.status === 401 && retry) {
      await this.session(true);
      return this.request(method, path, body, false);
    }
    const text = res.body.toString('utf8');
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    return { status: res.status, headers: res.headers, body: data };
  }

  async json(method, path, body) {
    const res = await this.request(method, path, body, true);
    if (res.status < 200 || res.status >= 300) {
      const detail =
        res.body && typeof res.body === 'object'
          ? (res.body.message ?? res.body.error ?? `HTTP ${res.status}`)
          : `HTTP ${res.status}`;
      throw new UpstreamHttpError(res.status, res.body, String(detail));
    }
    return res.body;
  }
}
