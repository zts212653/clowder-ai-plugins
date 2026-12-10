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
  readonly onUnauthorized?: () => void;
}

interface Session {
  readonly origin: string;
  readonly token: string;
  readonly lifetime: AbortController;
  cookie: string | undefined;
  exchange: Promise<string | undefined> | undefined;
  revoked: boolean;
}

export const RSI_SETUP_PATH = '/__clowder_rsi_setup';

const loopback = '127.0.0.1';
const browserMethods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const requestHeaders = [
  'accept',
  'accept-language',
  'content-type',
  'range',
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

function acceptsRequest(req: IncomingMessage, localOrigin: string, parentOrigin: string) {
  const { host, origin, referer } = req.headers;
  const fromParent = req.headers['sec-fetch-dest'] === 'iframe'
    && (referer === parentOrigin || referer?.startsWith(parentOrigin + '/'));
  const safeMethod = req.method === 'GET' || req.method === 'HEAD';
  const sameOrigin = req.headers['sec-fetch-site'] === 'same-origin';
  return host === new URL(localOrigin).host
    && !req.headers.forwarded && !req.headers['x-forwarded-host']
    && (!origin || origin === localOrigin)
    && (safeMethod ? fromParent || sameOrigin : sameOrigin && origin === localOrigin && browserMethods.has(req.method ?? ''))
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

function deniesFraming(headers: Headers) {
  if (headers.get('x-frame-options')?.split(',').some((value) => /^(?:deny|sameorigin)$/i.test(value.trim()))) return true;
  const policies = headers.get('content-security-policy')?.split(',') ?? [];
  return policies.some((policy) => {
    const directive = policy.split(';').map((part) => part.trim().split(/\s+/))
      .find(([name]) => name?.toLowerCase() === 'frame-ancestors');
    return directive && directive.length > 1 && directive.slice(1).every((source) => /^'(?:none|self)'$/i.test(source));
  });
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
  let localOrigin = '';
  let portalUrl = '';
  let stopPromise: Promise<void> | undefined;
  function refresh() {
    held?.lifetime.abort();
    held = undefined;
  }

  function invalidateSession() {
    if (!held) return;
    held.revoked = true;
    held.cookie = undefined;
    held.lifetime.abort();
    options.onUnauthorized?.();
  }

  function session(config: PortalConfiguration) {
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

  async function relay(req: IncomingMessage, res: ServerResponse) {
    const destination = req.headers['sec-fetch-dest'];
    const navigation = destination === 'iframe' || destination === 'document';
    const config = await options.readConfiguration();
    portalUrl = configuredOrigin(config.portalUrl);
    const local = new URL(req.url ?? '/', localOrigin);
    if (local.pathname === RSI_SETUP_PATH) {
      if (navigation) return sendPage(res, guide(options.hostOrigin, config.agentToken ? 'update' : 'unbound', portalUrl));
      res.writeHead(404).end();
      return;
    }
    const card = (state: Parameters<typeof fallback>[1]) => sendPage(res, fallback(options.hostOrigin, state, portalUrl));
    const current = session(config);
    if (!current || current.revoked) {
      if (navigation) return sendPage(res, guide(options.hostOrigin, current?.revoked ? 'unauthorized' : 'unbound', portalUrl));
      res.writeHead(401, { 'cache-control': 'no-store' }).end();
      return;
    }
    const target = new URL(local.pathname + local.search, current.origin);
    if (target.origin !== current.origin || !canRelayPath(target.pathname)) {
      res.writeHead(403).end();
      return;
    }
    const cookie = await exchangeCookie(current);
    if (!cookie) {
      if (navigation && current.revoked) return sendPage(res, guide(options.hostOrigin, 'unauthorized', portalUrl));
      if (navigation) return card('unavailable');
      res.writeHead(current.revoked ? 401 : 502, { 'cache-control': 'no-store' }).end();
      return;
    }
    const headers = new Headers({ cookie, origin: current.origin });
    const referer = req.headers.referer;
    if (referer && URL.canParse(referer)) {
      const source = new URL(referer);
      const rewritten = new URL(current.origin);
      rewritten.pathname = source.pathname;
      headers.set('referer', rewritten.href);
    }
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
    if (upstream.status === 401) {
      closeBody(upstream);
      if (held === current) invalidateSession();
      if (navigation) return sendPage(res, guide(options.hostOrigin, 'unauthorized', portalUrl));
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
      res.setHeader('location', localOrigin + next.pathname + next.search + next.hash);
    } else if (!upstream.ok) {
      closeBody(upstream);
      if (navigation) return card('unavailable');
      res.writeHead(upstream.status, { 'cache-control': 'no-store' }).end();
      return;
    } else {
      const contentType = upstream.headers.get('content-type') ?? '';
      if ((navigation || /html|xhtml|svg/i.test(contentType)) && deniesFraming(upstream.headers)) {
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

  const server = createServer((req, res) => {
    if (!acceptsRequest(req, localOrigin, options.hostOrigin)) {
      res.writeHead(403).end();
      return;
    }
    void relay(req, res).catch(() => {
      if (res.destroyed) return;
      if (res.headersSent) res.destroy();
      else sendPage(res, fallback(options.hostOrigin, 'unavailable', portalUrl));
    });
  });

  localOrigin = await listen(server);

  return {
    origin: localOrigin,
    url: localOrigin + '/',
    invalidateSession,
    refresh,
    stop() {
      lifetime.abort();
      refresh();
      stopPromise ??= close(server);
      return stopPromise;
    },
  };
}
