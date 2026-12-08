import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { posix } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fallback, guide } from '../web/pages.js';

interface PortalConfiguration {
  readonly portalUrl: string;
  readonly agentToken?: string | undefined;
}

interface PortalProxyOptions {
  readonly hostOrigin: string;
  readonly readConfiguration: () => Promise<PortalConfiguration>;
  readonly timeoutMs?: number;
}

interface Session {
  readonly origin: string;
  readonly token: string;
  readonly lifetime: AbortController;
  cookie: string | undefined;
  exchange: Promise<string | undefined> | undefined;
  revoked: boolean;
}

const loopback = '127.0.0.1';
const browserMethods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const requestHeaders = [
  'accept',
  'accept-language',
  'content-type',
  'origin',
  'range',
  'referer',
  'x-csrf-token',
  'x-requested-with',
  'x-xsrf-token',
] as const;
const relayHeaders = [
  'accept-ranges',
  'content-disposition',
  'content-range',
  'content-security-policy',
  'content-security-policy-report-only',
  'content-type',
  'referrer-policy',
  'x-content-type-options',
  'x-frame-options',
] as const;

async function listen(server: Server) {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, loopback, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Portal listener unavailable');
  return 'http://' + loopback + ':' + address.port;
}

function close(server: Server) {
  return new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

function configuredOrigin(value: string) {
  const url = new URL(value);
  if ((url.protocol !== 'https:' && (url.protocol !== 'http:' || url.hostname !== loopback))
    || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Invalid portal origin');
  }
  return url.origin;
}

function acceptsRequest(req: IncomingMessage, localOrigin: string, parentOrigin: string, relay = false) {
  const { host, origin, referer } = req.headers;
  const fromParent = req.headers['sec-fetch-dest'] === 'iframe'
    && (referer === parentOrigin || referer?.startsWith(parentOrigin + '/'));
  const safeMethod = req.method === 'GET' || req.method === 'HEAD';
  const sameOrigin = req.headers['sec-fetch-site'] === 'same-origin';
  return host === new URL(localOrigin).host
    && !req.headers.forwarded && !req.headers['x-forwarded-host']
    && (!origin || origin === localOrigin)
    && (safeMethod ? fromParent || sameOrigin : relay && sameOrigin && origin === localOrigin && browserMethods.has(req.method ?? ''))
    && /^\/(?!\/)/.test(req.url ?? '') && !req.url?.includes('\\');
}

function canRelayPath(pathname: string) {
  try {
    const path = posix.normalize(decodeURIComponent(pathname).replaceAll('\\', '/'));
    return !/^\/auth(?:[\/;]|$)/i.test(path);
  } catch {
    return false;
  }
}

function permitsFraming(headers: Headers, ancestors: readonly string[]) {
  // The relay and both ancestors are cross-origin. XFO has no compatible value here.
  if (headers.has('x-frame-options')) return false;
  const policies = headers.get('content-security-policy')?.split(',') ?? [];
  const frameDirectives = policies.flatMap((policy) => {
    const directive = policy.split(';').map((part) => part.trim().split(/\s+/))
      .find(([name]) => name?.toLowerCase() === 'frame-ancestors');
    return directive ? [directive.slice(1)] : [];
  });
  return frameDirectives.length > 0
    && frameDirectives.every((directive) => !directive.includes("'none'") && ancestors.every((origin) => {
      const url = new URL(origin);
      return directive.includes(origin) || directive.includes(url.protocol + '//' + url.hostname + ':*');
    }));
}

function sendPage(response: ServerResponse, page: { html: string; policy: string }, status = 200) {
  response.writeHead(status, {
    'cache-control': 'no-store',
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': page.policy,
    'referrer-policy': 'origin',
    'x-content-type-options': 'nosniff',
  }).end(page.html);
}

function closeBody(response: Response) {
  void response.body?.cancel().catch(() => undefined);
}

export async function startPortalProxy(options: PortalProxyOptions) {
  const parent = new URL(options.hostOrigin);
  if (!/^https?:$/.test(parent.protocol) || parent.origin !== options.hostOrigin) {
    throw new Error('Invalid host origin');
  }
  const lifetime = new AbortController();
  const timeoutMs = options.timeoutMs ?? 10_000;
  let held: Session | undefined;
  let guideOrigin = '';
  let relayOrigin = '';
  let stopPromise: Promise<void> | undefined;
  const guidePath = '/rsi-guide/' + randomBytes(24).toString('base64url');
  const capabilityName = 'rsi_embed_' + randomBytes(8).toString('hex');
  const capability = capabilityName + '=' + randomBytes(24).toString('base64url');
  const capabilityCookie = capability + '; Path=/; HttpOnly; Secure; SameSite=None; Partitioned; Max-Age=1800';

  function refresh() {
    held?.lifetime.abort();
    held = undefined;
  }

  function invalidateSession() {
    if (!held) return;
    held.revoked = true;
    held.cookie = undefined;
    held.lifetime.abort();
  }

  async function session() {
    const config = await options.readConfiguration();
    if (!config.agentToken) {
      refresh();
      return undefined;
    }
    const origin = configuredOrigin(config.portalUrl);
    if (held?.origin !== origin || held.token !== config.agentToken) {
      refresh();
      held = {
        origin, token: config.agentToken, revoked: false, cookie: undefined,
        exchange: undefined, lifetime: new AbortController(),
      };
    }
    return held;
  }

  function requestSignal(state: Session) {
    return AbortSignal.any([lifetime.signal, state.lifetime.signal, AbortSignal.timeout(timeoutMs)]);
  }

  async function exchangeCookie(state: Session) {
    if (state.revoked || state.cookie) return state.cookie;
    state.exchange ??= (async () => {
      const response = await fetch(new URL('/auth/agent-token', state.origin), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: state.token }),
        redirect: 'manual',
        signal: requestSignal(state),
      });
      closeBody(response);
      if (response.status === 401 || response.status === 403) {
        if (held === state) invalidateSession();
        return undefined;
      }
      if (!response.ok || state.lifetime.signal.aborted) return undefined;
      state.cookie = response.headers.getSetCookie().flatMap((header) => /^lab_session=[^\s;,]+/.exec(header) ?? [])[0];
      return state.cookie;
    })().finally(() => { state.exchange = undefined; });
    return state.exchange;
  }

  const guideServer = createServer((req, res) => {
    if (!acceptsRequest(req, guideOrigin, options.hostOrigin) || req.url !== guidePath) {
      res.writeHead(403).end();
      return;
    }
    res.setHeader('set-cookie', capabilityCookie);
    void session().then(
      (state) => sendPage(res, guide(options.hostOrigin, relayOrigin, state?.revoked ? 'unauthorized' : state ? 'connected' : 'unbound')),
      () => sendPage(res, fallback(options.hostOrigin, 'unavailable')),
    );
  });

  async function relay(req: IncomingMessage, res: ServerResponse) {
    const ancestors = [options.hostOrigin, guideOrigin];
    const card = (state: Parameters<typeof fallback>[1]) => sendPage(res, fallback(ancestors.join(' '), state));
    const current = await session();
    if (!current) return card('unauthorized');
    const target = new URL(req.url ?? '/', current.origin);
    if (target.origin !== current.origin || !canRelayPath(target.pathname)) {
      res.writeHead(403).end();
      return;
    }
    const cookie = await exchangeCookie(current);
    if (!cookie) return card(current.revoked ? 'unauthorized' : 'unavailable');
    const headers = new Headers({ cookie });
    for (const name of requestHeaders) {
      const value = req.headers[name];
      if (typeof value === 'string') headers.set(name, value);
    }
    const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : Readable.toWeb(req) as BodyInit;
    const upstream = await fetch(target, {
      method: req.method,
      headers,
      ...(body ? { body, duplex: 'half' } : {}),
      redirect: 'manual',
      signal: requestSignal(current),
    });
    const destination = req.headers['sec-fetch-dest'];
    const navigation = destination === 'iframe' || destination === 'document';
    if (upstream.status === 401) {
      closeBody(upstream);
      if (held === current) invalidateSession();
      if (navigation) return card('unauthorized');
      res.writeHead(401, { 'cache-control': 'no-store' }).end();
      return;
    }
    if (upstream.status >= 300 && upstream.status < 400) {
      closeBody(upstream);
      const location = upstream.headers.get('location');
      const next = location && URL.canParse(location, target) ? new URL(location, target) : null;
      if (!next || next.origin !== current.origin || next.username || next.password
        || !canRelayPath(next.pathname) || next.searchParams.has('token')) {
        return card('unavailable');
      }
      res.setHeader('location', relayOrigin + next.pathname + next.search + next.hash);
    } else if (!upstream.ok) {
      closeBody(upstream);
      if (navigation) return card('unavailable');
      res.writeHead(upstream.status, { 'cache-control': 'no-store' }).end();
      return;
    } else {
      const contentType = upstream.headers.get('content-type') ?? '';
      if ((navigation || /html|xhtml|svg/i.test(contentType)) && !permitsFraming(upstream.headers, ancestors)) {
        closeBody(upstream);
        return card('framing');
      }
    }

    res.setHeader('cache-control', 'no-store');
    for (const key of relayHeaders) {
      const value = upstream.headers.get(key);
      if (value !== null) res.setHeader(key, value);
    }
    res.writeHead(upstream.status);
    if (upstream.body && upstream.status < 300) await pipeline(upstream.body, res);
    else res.end();
  }

  const relayServer = createServer((req, res) => {
    if (!acceptsRequest(req, relayOrigin, guideOrigin, true)) {
      res.writeHead(403).end();
      return;
    }
    if (!req.headers.cookie?.split(';').some((part) => part.trim() === capability)) {
      sendPage(res, fallback(options.hostOrigin + ' ' + guideOrigin, 'access'), 403);
      return;
    }
    res.setHeader('set-cookie', capabilityCookie);
    void relay(req, res).catch(() => {
      if (res.destroyed) return;
      if (res.headersSent) res.destroy();
      else sendPage(res, fallback(options.hostOrigin + ' ' + guideOrigin, 'unavailable'));
    });
  });

  const [guideListen, relayListen] = await Promise.allSettled([listen(guideServer), listen(relayServer)]);
  if (guideListen.status !== 'fulfilled' || relayListen.status !== 'fulfilled') {
    await Promise.all([close(guideServer), close(relayServer)]);
    throw new Error('Could not start the RSI Lab loopback listeners');
  }
  guideOrigin = guideListen.value;
  relayOrigin = relayListen.value;

  return {
    origin: guideOrigin,
    url: guideOrigin + guidePath,
    relayOrigin,
    invalidateSession,
    refresh,
    stop() {
      lifetime.abort();
      refresh();
      stopPromise ??= Promise.all([close(guideServer), close(relayServer)]).then(() => undefined);
      return stopPromise;
    },
  };
}
