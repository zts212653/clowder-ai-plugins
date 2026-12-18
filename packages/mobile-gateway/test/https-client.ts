import { request } from 'node:https';
import type { TLSSocket } from 'node:tls';
import { parseSse } from './helpers.ts';

export interface Call {
  status: number;
  headers: Record<string, unknown>;
  body: any;
  /** SHA-256 of the server certificate, lowercase hex: what the app pins. */
  fingerprint: string;
}

/** One HTTPS request to the gateway. Certificate checks are off; the test compares the fingerprint instead, as the app does. */
export function call(
  port: number,
  method: string,
  path: string,
  options: { key?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<Call> {
  return new Promise((resolve, reject) => {
    const payload = options.body === undefined ? undefined : Buffer.from(JSON.stringify(options.body));
    const req = request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        rejectUnauthorized: false,
        agent: false,
        headers: {
          ...(options.headers ?? {}),
          ...(options.key ? { authorization: `Bearer ${options.key}` } : {}),
          ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}),
        },
      },
      (res) => {
        const fingerprint = (res.socket as TLSSocket).getPeerCertificate().fingerprint256.replaceAll(':', '').toLowerCase();
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks);
          const type = String(res.headers['content-type'] ?? '');
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: type.includes('json') ? JSON.parse(raw.toString('utf8')) : raw, fingerprint });
        });
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

/** An open `/v1/events` stream that collects parsed events. */
export function events(port: number, key: string, lastEventId?: string) {
  let text = '';
  let closed = false;
  const req = request({
    host: '127.0.0.1',
    port,
    path: '/v1/events',
    rejectUnauthorized: false,
    agent: false,
    headers: { authorization: `Bearer ${key}`, ...(lastEventId ? { 'last-event-id': lastEventId } : {}) },
  });
  req.on('response', (res) => {
    res.setEncoding('utf8');
    res.on('data', (c) => (text += c));
    res.on('end', () => (closed = true));
    res.on('close', () => (closed = true));
  });
  req.on('error', () => (closed = true));
  req.end();
  const list = () => parseSse(text).filter((e) => e.event);
  return {
    list,
    get closed() {
      return closed;
    },
    async waitFor(pred: (e: ReturnType<typeof list>[number]) => boolean, ms = 8000) {
      const stop = Date.now() + ms;
      while (Date.now() < stop) {
        const hit = list().find(pred);
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`event not seen; got ${JSON.stringify(list().map((e) => e.event))}`);
    },
    close: () => req.destroy(),
  };
}

export async function until(fn: () => Promise<boolean> | boolean, ms = 8000): Promise<void> {
  const stop = Date.now() + ms;
  while (Date.now() < stop) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('condition not met in time');
}
