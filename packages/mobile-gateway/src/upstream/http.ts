import { Agent, request as httpRequest, type IncomingHttpHeaders } from 'node:http';

export interface UpstreamSession {
  /** `name=value` for the Cookie header. */
  readonly cookie: string;
  readonly userId: string;
  readonly csrfToken: string | null;
}

export class UpstreamError extends Error {
  constructor(
    readonly status: number,
    readonly body: unknown,
    message: string,
  ) {
    super(message);
  }

  get code(): string | undefined {
    const code = (this.body as { code?: unknown } | null)?.code;
    return typeof code === 'string' ? code : undefined;
  }
}

export interface RawResponse {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: Buffer;
}

export interface UpstreamClientOptions {
  readonly baseUrl: string;
  readonly timeoutMs?: number;
  /** Called when the API issued a different session (it restarted, or the old one expired). */
  readonly onSessionChanged?: (session: UpstreamSession) => void;
}

const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

/**
 * Loopback client for the local Cat Café API. It never sends forwarding headers, and no Origin unless a
 * call asks for one, so the API treats it as the owner on this Mac (`/api/session` mints the owner
 * session for direct loopback).
 */
export class UpstreamClient {
  readonly #base: URL;
  readonly #agent = new Agent({ keepAlive: true, maxSockets: 8 });
  readonly #timeoutMs: number;
  #session: UpstreamSession | null = null;
  #stale = false;
  #pending: Promise<UpstreamSession> | null = null;

  constructor(private readonly options: UpstreamClientOptions) {
    this.#base = new URL(options.baseUrl);
    this.#timeoutMs = options.timeoutMs ?? 30_000;
  }

  get currentSession(): UpstreamSession | null {
    return this.#session;
  }

  close(): void {
    this.#agent.destroy();
  }

  /**
   * The API may have restarted (the socket dropped). Many reads fall back to `default-user` instead of
   * answering 401 when the cookie is unknown, so re-check the session before the next request.
   */
  markStale(): void {
    if (this.#session) this.#stale = true;
  }

  raw(method: string, path: string, init: { headers?: Record<string, string>; body?: Buffer; base?: string } = {}): Promise<RawResponse> {
    const url = new URL(path, init.base ?? this.#base);
    return new Promise((resolve, reject) => {
      const req = httpRequest(
        url,
        { method, agent: init.base ? undefined : this.#agent, headers: { accept: 'application/json', ...(init.headers ?? {}) }, timeout: this.#timeoutMs },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_RESPONSE_BYTES) {
              req.destroy(new Error('upstream response too large'));
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
          res.on('error', reject);
        },
      );
      req.on('timeout', () => req.destroy(new Error(`upstream ${method} ${url.pathname} timed out`)));
      req.on('error', reject);
      req.end(init.body);
    });
  }

  /**
   * Current owner session. Sends the cookie we hold: the API echoes the same session while it is
   * valid and mints a new one (Set-Cookie) after a restart.
   */
  session(force = false): Promise<UpstreamSession> {
    if (this.#session && !force && !this.#stale) return Promise.resolve(this.#session);
    this.#pending ??= this.#fetchSession().finally(() => {
      this.#pending = null;
    });
    return this.#pending;
  }

  async #fetchSession(): Promise<UpstreamSession> {
    const previous = this.#session;
    const res = await this.raw('GET', '/api/session', { headers: previous ? { cookie: previous.cookie } : {} });
    if (res.status !== 200) throw new UpstreamError(res.status, null, `session request failed (${res.status})`);
    const body = JSON.parse(res.body.toString('utf8')) as { userId?: string; csrfToken?: string };
    const setCookie = res.headers['set-cookie'];
    const fresh = (Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [])
      .map((c) => c.split(';')[0]!.trim())
      .filter((c) => c.includes('='));
    const cookie = fresh.length ? fresh.join('; ') : previous?.cookie;
    if (!cookie || typeof body.userId !== 'string') throw new UpstreamError(res.status, body, 'session response carried no cookie');
    const session: UpstreamSession = { cookie, userId: body.userId, csrfToken: body.csrfToken ?? null };
    this.#session = session;
    this.#stale = false;
    if (previous && previous.cookie !== cookie) this.options.onSessionChanged?.(session);
    return session;
  }

  async #call(method: string, path: string, body: unknown, retry: boolean, extra: Record<string, string> = {}): Promise<{ status: number; body: unknown }> {
    const session = await this.session();
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf8');
    const res = await this.raw(method, path, {
      headers: {
        ...extra,
        cookie: session.cookie,
        // An explicit length: Node does not chunk a DELETE body, so without it the body never reaches the API.
        ...(payload ? { 'content-type': 'application/json', 'content-length': String(payload.length) } : {}),
        ...(session.csrfToken && method !== 'GET' ? { 'x-csrf-token': session.csrfToken } : {}),
      },
      ...(payload ? { body: payload } : {}),
    });
    if (res.status === 401 && retry) {
      await this.session(true);
      return this.#call(method, path, body, false, extra);
    }
    const text = res.body.toString('utf8');
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }
    return { status: res.status, body: parsed };
  }

  /**
   * JSON request; non-2xx becomes UpstreamError. One automatic re-session on 401. `headers` adds to
   * the request (the session, CSRF and body headers always win).
   */
  async json<T>(method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', path: string, body?: unknown, headers?: Record<string, string>): Promise<T> {
    const res = await this.#call(method, path, body, true, headers);
    if (res.status < 200 || res.status >= 300) throw new UpstreamError(res.status, res.body, `${method} ${path.split('?')[0]} → ${res.status}`);
    return res.body as T;
  }

  /** Like json() but returns non-2xx responses instead of throwing (for endpoints whose 409/429 we map). */
  send(method: 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown): Promise<{ status: number; body: unknown }> {
    return this.#call(method, path, body, true);
  }
}

export function query(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) search.set(k, String(v));
  const s = search.toString();
  return s ? `?${s}` : '';
}
