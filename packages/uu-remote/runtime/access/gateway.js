// Adapted from mindfn/Hostlet-plugins remote-access @ 923fee1 (MIT, see LICENSE).
import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { HttpError } from './platform.js';

import { openDevices, renewCookie } from './devices.js';

// Only explicit, public PWA assets can be read without dispatching an authenticated request.
const shell = new Map([
  ['/manifest.webmanifest', 'application/manifest+json'],
  ['/access.css', 'text/css'],
  ['/sw.js', 'text/javascript'],
  ['/apple-touch-icon.png', 'image/png'],
  ['/icon-192.png', 'image/png'],
  ['/icon-512.png', 'image/png'],
  ['/favicon.svg', 'image/svg+xml'],
]);
// Public icon and manifest assets must remain cacheable: iOS's Home Screen icon fetcher drops icons served with no-store.
const cacheableShell = new Set([
  '/manifest.webmanifest',
  '/apple-touch-icon.png',
  '/icon-192.png',
  '/icon-512.png',
  '/favicon.svg',
]);

function json(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(data));
}

async function input(raw) {
  const chunks = [];
  let total = 0;
  for await (const part of raw.iterator({ destroyOnReturn: false })) {
    if ((total += part.length) > 2048) throw new HttpError(413, '请求过大');
    chunks.push(part);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString());
    if (typeof value?.code === 'string') return value;
  } catch {
    /* Return the same error for all invalid form submissions. */
  }
  throw new HttpError(400, '请填写配对码');
}

export function createGateway(home, dir, entry, options) {
  const current = new AsyncLocalStorage();
  const streams = new Map();
  const assets = join(dir, 'public');
  let origin;
  function disconnect(id) {
    for (const res of streams.get(id) ?? []) res.end();
    streams.delete(id);
  }
  const devices = openDevices(home, options.deviceFile, options.changed, disconnect);
  function publish(next) {
    if (next === origin) return;
    origin = next;
    devices.cancel();
    for (const id of streams.keys()) disconnect(id);
  }
  async function handle(raw, res) {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('x-frame-options', 'DENY');
    const address = origin;
    const host = raw.headers.host?.toLowerCase();
    // The published origin names the scheme: HTTPS behind a tunnel, plain HTTP on a LAN address.
    const scheme = address?.slice(0, address.indexOf('//') + 2);
    if (
      !address ||
      !host ||
      !scheme ||
      (address !== scheme + host && address + (scheme === 'https://' ? ':443' : ':80') !== scheme + host)
    ) {
      return json(res, 403, { error: '未启用这个入口' });
    }
    const url = URL.parse(raw.url ?? '/', address);
    if (!url || url.origin !== address) return json(res, 400, { error: '无效地址' });
    const path = url.pathname;
    const read = raw.method === 'GET' || raw.method === 'HEAD';
    if ((!read || raw.headers.origin !== undefined) && raw.headers.origin !== address) {
      return json(res, 403, { error: '只接受当前入口的同源请求' });
    }
    if (raw.headers.authorization) return json(res, 403, { error: '网关仅接受设备凭据' });
    if (read && shell.has(path)) {
      const body = readFileSync(join(assets, path));
      if (cacheableShell.has(path)) res.setHeader('cache-control', 'public, max-age=3600');
      res.setHeader('content-type', shell.get(path));
      res.setHeader('content-length', String(body.length));
      res.end(raw.method === 'HEAD' ? undefined : body);
      return;
    }
    if (read && (path === '/pair' || path === '/pair/' || path === '/pair.js')) {
      const script = path === '/pair.js';
      const content = readFileSync(join(dir, 'public', script ? 'pair.js' : 'pair.html'), 'utf8');
      res.setHeader('content-type', script ? 'text/javascript' : 'text/html; charset=utf-8');
      res.setHeader(
        'content-security-policy',
        "default-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'",
      );
      res.end(script ? content : content.replace('KEY_REQUIRED', options.key.enabled() ? 'true' : 'false'));
      return;
    }
    const key = raw.headers['x-clowder-access-key'];
    if (raw.method === 'POST' && path === '/api/pair') {
      const data = await input(raw);
      if (address !== origin) return json(res, 403, { error: '入口已变更' });
      const supplied = typeof key === 'string' ? key : typeof data.key === 'string' ? data.key : '';
      const name =
        typeof data.name === 'string' ? data.name : (raw.headers['user-agent']?.match(/\(([^;)]+)/)?.[1] ?? '');
      const rawClient = typeof data.clientId === 'string' ? data.clientId.trim() : '';
      const clientId = /^[a-z0-9_-]{8,64}$/i.test(rawClient) ? rawClient : undefined;
      const paired = await devices.pair(address, data.code, name, () => options.key.matchesKey(supplied), clientId);
      if (!paired) return json(res, 400, { error: '配对信息无效或已过期' });
      renewCookie(res, paired.credential, address.startsWith('https:'));
      return json(res, 200, { ok: true, deviceId: paired.id });
    }
    const header = raw.headers['x-clowder-device'];
    const credential =
      header === undefined ? /(?:^|;\s*)clowder_remote=([^;]+)/.exec(raw.headers.cookie ?? '')?.[1] : header;
    const verifyKey =
      header === undefined
        ? undefined
        : async () => (await options.key.matchesKey(typeof key === 'string' ? key : '')) && address === origin;
    const id = typeof credential === 'string' && (await devices.authenticate(address, credential, verifyKey));
    if (!id || address !== origin) {
      if (read && path === '/') {
        res.writeHead(302, { location: '/pair' }).end();
        return;
      }
      return json(res, 401, { error: '请先配对设备', redirect: '/' });
    }
    // A phone may forget itself, never any other device. Origin was checked above.
    if (raw.method === 'POST' && path === '/api/unpair') {
      if (raw.headers['x-clowder-unpair'] !== 'self') return json(res, 403, { error: '请从工作台退出' });
      devices.revoke(id);
      res.setHeader(
        'set-cookie',
        'clowder_remote=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0' +
          (address.startsWith('https:') ? '; Secure' : ''),
      );
      return json(res, 200, { ok: true });
    }
    if (header === undefined) renewCookie(res, credential, address.startsWith('https:'));
    // Transport credentials never become input to a downstream plugin.
    delete raw.headers['x-clowder-access-key'];
    delete raw.headers['x-clowder-device'];
    delete raw.headers.cookie;
    await current.run(id, () =>
      entry.dispatch(raw, res, () => origin === address && devices.list().some((item) => item.id === id)),
    );
    // Streaming routes return when they attach the writer. Keep the writer until it disconnects.
    if (!res.writableEnded && !res.destroyed && res.headersSent) {
      if (address !== origin || !devices.list().some((device) => device.id === id)) {
        res.end();
        return;
      }
      const active = streams.get(id) ?? new Set();
      streams.set(id, active);
      active.add(res);
      res.once('close', () => {
        active.delete(res);
        if (!active.size && streams.get(id) === active) streams.delete(id);
      });
    }
  }
  let server;
  function unlisten() {
    publish();
    // A stop or port change from a paired device can finish its own response.
    server?.close();
    server?.closeAllConnections();
    server = undefined;
  }
  return {
    devices,
    publish,
    unlisten,
    current: () => current.getStore(),
    origin: () => origin,
    /** Listen on loopback for a tunnel, or on one LAN address the phone reaches directly. */
    async listen(port, beforeSwitch, bind = '127.0.0.1') {
      const next = createServer({ requestTimeout: 30000, headersTimeout: 15000 }, (raw, res) => {
        if (server !== next) return json(res, 503, { error: '入口已变更' });
        void handle(raw, res).catch((error) => {
          if (res.headersSent) return res.destroy();
          if (error instanceof HttpError) return json(res, error.status, { error: error.message });
          home.log?.('warn', 'Remote gateway request failed');
          json(res, 500, { error: '网关处理失败' });
        });
      });
      await new Promise((resolve, reject) => {
        next.once('error', reject);
        next.listen(port, bind, () => {
          next.off('error', reject);
          resolve();
        });
      });
      // Keep the previous listener on bind or persistence failure.
      try {
        beforeSwitch?.();
      } catch (error) {
        next.close();
        throw error;
      }
      unlisten();
      server = next;
      return 'http://' + bind + ':' + next.address().port;
    },
    async close() {
      publish();
      const active = server;
      if (active?.listening)
        await new Promise((resolve) => {
          active.close(() => resolve());
          active.closeAllConnections();
        });
      devices.flush();
    },
  };
}
