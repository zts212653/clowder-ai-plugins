import { Agent, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage } from 'node:http';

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

/** A body with its content type. */
export interface Payload {
  readonly bytes: Buffer;
  readonly type: string;
}

const jsonPayload = (body: unknown): Payload | undefined =>
  body === undefined ? undefined : { bytes: Buffer.from(JSON.stringify(body), 'utf8'), type: 'application/json' };

export interface RawInit {
  readonly headers?: Record<string, string>;
  readonly body?: Buffer;
  readonly base?: string;
  /** The largest body read (default 64 MB); past it the request rejects with UpstreamTooLarge. */
  readonly maxBytes?: number;
  /** Whether to read the body of this answer; when not, it resolves with an empty body and the rest is dropped. */
  readonly wantBody?: (status: number, headers: IncomingHttpHeaders) => boolean;
}

/** The API answered with more than the caller reads. */
export class UpstreamTooLarge extends Error {
  constructor(readonly maxBytes: number) {
    super(`upstream response larger than ${maxBytes} bytes`);
  }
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

  raw(method: string, path: string, init: RawInit = {}): Promise<RawResponse> {
    const url = new URL(path, init.base ?? this.#base);
    const max = init.maxBytes ?? MAX_RESPONSE_BYTES;
    return new Promise((resolve, reject) => {
      const req = httpRequest(
        url,
        { method, agent: init.base ? undefined : this.#agent, headers: { accept: 'application/json', ...(init.headers ?? {}) }, timeout: this.#timeoutMs },
        (res) => {
          // First: a request destroyed below makes its response emit an error too.
          res.on('error', reject);
          const status = res.statusCode ?? 0;
          if (init.wantBody && !init.wantBody(status, res.headers)) {
            // Answered without reading on: nothing of it is used (a video where a picture was asked for).
            resolve({ status, headers: res.headers, body: Buffer.alloc(0) });
            req.destroy();
            return;
          }
          if (Number(res.headers['content-length']) > max) {
            req.destroy(new UpstreamTooLarge(max));
            return;
          }
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > max) {
              req.destroy(new UpstreamTooLarge(max));
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => resolve({ status, headers: res.headers, body: Buffer.concat(chunks) }));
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

  /**
   * A request with the owner session (and its CSRF token on writes), the answer as it came. On 401 the
   * session is read again and the request goes once more.
   */
  async #authed(method: string, path: string, init: { headers?: Record<string, string>; payload?: Payload; maxBytes?: number; wantBody?: RawInit['wantBody'] }, retry = true): Promise<RawResponse> {
    const session = await this.session();
    const { payload } = init;
    const res = await this.raw(method, path, {
      headers: {
        ...init.headers,
        cookie: session.cookie,
        // An explicit length: Node does not chunk a DELETE body, so without it the body never reaches the API.
        ...(payload ? { 'content-type': payload.type, 'content-length': String(payload.bytes.length) } : {}),
        ...(session.csrfToken && method !== 'GET' ? { 'x-csrf-token': session.csrfToken } : {}),
      },
      ...(payload ? { body: payload.bytes } : {}),
      ...(init.maxBytes ? { maxBytes: init.maxBytes } : {}),
      ...(init.wantBody ? { wantBody: init.wantBody } : {}),
    });
    if (res.status === 401 && retry) {
      await this.session(true);
      return this.#authed(method, path, init, false);
    }
    return res;
  }

  async #call(method: string, path: string, payload: Payload | undefined, extra: Record<string, string> = {}): Promise<{ status: number; body: unknown }> {
    const res = await this.#authed(method, path, { headers: extra, ...(payload ? { payload } : {}) });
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
    const res = await this.#call(method, path, jsonPayload(body), headers);
    if (res.status < 200 || res.status >= 300) throw new UpstreamError(res.status, res.body, `${method} ${path.split('?')[0]} → ${res.status}`);
    return res.body as T;
  }

  /** Like json() but returns non-2xx responses instead of throwing (for endpoints whose 409/429 we map). */
  send(method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<{ status: number; body: unknown }> {
    return this.#call(method, path, jsonPayload(body));
  }

  /** Like send() with a body the caller encoded (a multipart form): its bytes and content type. */
  sendEncoded(method: 'POST', path: string, payload: Payload): Promise<{ status: number; body: unknown }> {
    return this.#call(method, path, payload);
  }

  /**
   * Owner-authenticated raw HTTP forward for allowlisted host endpoints (To-do, Approval Hub,
   * shell-copy ETag, producer reads/decisions). Preserves exact status, headers, and UTF-8 bytes
   * without throwing on non-2xx or dropping unknown fields.
   */
  forward(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    init: { body?: unknown; headers?: Record<string, string>; maxBytes?: number } = {},
  ): Promise<RawResponse> {
    const payload = jsonPayload(init.body);
    return this.#authed(method, path, {
      headers: init.headers,
      ...(payload ? { payload } : {}),
      ...(init.maxBytes !== undefined ? { maxBytes: init.maxBytes } : {}),
    });
  }

  /**
   * GET with the owner session, the answer as it came (bytes and headers), for a file the gateway passes on.
   * `wantBody` decides from the status and headers whether the body is read at all; a body over `maxBytes`
   * rejects with UpstreamTooLarge.
   */
  fetchFile(path: string, init: { accept: string; maxBytes: number; wantBody?: RawInit['wantBody'] }): Promise<RawResponse> {
    return this.#authed('GET', path, { headers: { accept: init.accept }, maxBytes: init.maxBytes, ...(init.wantBody ? { wantBody: init.wantBody } : {}) });
  }

  /**
   * Opens a streaming GET response with the owner session (and one 401 re-session retry before headers
   * are handed back). Supports optional `Range` forwarding for progressive video/media playback without
   * buffering whole files in gateway RAM. Caller must pipe or call `close()`.
   */
  async openStream(
    path: string,
    init: { headers?: Record<string, string>; signal?: AbortSignal } = {},
    retry = true,
  ): Promise<{ status: number; headers: IncomingHttpHeaders; stream: IncomingMessage; close: () => void }> {
    const session = await this.session();
    const url = new URL(path, this.#base);
    return new Promise((resolve, reject) => {
      const req = httpRequest(
        url,
        {
          method: 'GET',
          agent: this.#agent,
          headers: { ...(init.headers ?? {}), cookie: session.cookie },
          timeout: this.#timeoutMs,
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status === 401 && retry) {
            res.resume();
            this.session(true)
              .then(() => this.openStream(path, init, false))
              .then(resolve, reject);
            return;
          }
          resolve({
            status,
            headers: res.headers,
            stream: res,
            close: () => {
              res.destroy();
              req.destroy();
            },
          });
        },
      );
      const onAbort = () => req.destroy(new Error('stream aborted'));
      if (init.signal) {
        if (init.signal.aborted) {
          onAbort();
          return;
        }
        init.signal.addEventListener('abort', onAbort, { once: true });
        req.on('close', () => init.signal?.removeEventListener('abort', onAbort));
      }
      req.on('timeout', () => req.destroy(new Error(`upstream GET ${url.pathname} timed out`)));
      req.on('error', reject);
      req.end();
    });
  }
}

export function query(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) search.set(k, String(v));
  const s = search.toString();
  return s ? `?${s}` : '';
}
