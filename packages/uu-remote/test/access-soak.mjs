// Optional time-based integration run. Only binds an ephemeral loopback port in a fresh fixture.
// Run with node test/access-soak.mjs [minutes]. Default 12 minutes exercises a real code expiry.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createGateway } from '../runtime/access/gateway.js';
import { accessKey } from '../runtime/access/access-key.js';
import { workspaceEntry } from '../runtime/access/workspace.js';

const duration = Number(process.argv[2] || 12) * 60000;
assert.ok(duration >= 1000 && duration <= 5 * 3600000);
const root = fileURLToPath(new URL('../', import.meta.url));
const read = (file) => readFileSync(join(root, file), 'utf8');
const dir = mkdtempSync(join(tmpdir(), 'clowder-mobile-soak-'));
const home = { dir };
const service = {
  async dispatchRpc(op) {
    assert.equal(op, 'dashboard');
    return {
      threads: [{ id: 'fixture', title: 'Mobile' }],
      activeThread: { id: 'fixture', messages: [] },
      server: { nativeConsoleUrl: 'private' },
    };
  },
};
const start = Date.now();
const until = start + duration;
const stats = { rounds: 0, requests: 0, revocations: 0, restarts: 0, expired: 0, maxMs: 0 };
let gateway,
  origin,
  port = 0,
  clients = [];
const key = accessKey(home, join(dir, 'key.json'));
const report = () =>
  console.log(
    JSON.stringify({
      elapsed: Math.round((Date.now() - start) / 1000),
      ...stats,
      rssMB: Math.round(process.memoryUsage().rss / 1048576),
    }),
  );
async function boot() {
  gateway = createGateway(
    home,
    join(root, 'runtime/access'),
    workspaceEntry(service, read('ui/remote.css'), read('ui/remote.js')),
    { deviceFile: join(dir, 'devices.json'), key, changed() {} },
  );
  origin = await gateway.listen(port);
  gateway.publish(origin);
  port = Number(new URL(origin).port);
}
async function page(cookie) {
  const res = await fetch(origin + '/', { headers: { cookie }, redirect: 'manual', signal: AbortSignal.timeout(5000) });
  assert.equal(res.status, 200);
  return { origin, cookie, 'x-uu-remote-csrf': (await res.text()).match(/data-csrf="([^"]+)"/)[1] };
}
async function redeem(code, clientId) {
  const res = await fetch(origin + '/api/pair', {
    method: 'POST',
    headers: { origin },
    body: JSON.stringify({ code, clientId, key: 'fixture-key' }),
    signal: AbortSignal.timeout(5000),
  });
  await res.text();
  return res;
}
async function pair(i) {
  const res = await redeem(gateway.devices.start(origin).code, 'browser-' + i);
  assert.equal(res.status, 200);
  return page(res.headers.get('set-cookie').split(';')[0]);
}
async function poll(headers, status = 200) {
  const t = Date.now();
  const res = await fetch(origin + '/remote/api/rpc', {
    method: 'POST',
    headers,
    body: JSON.stringify({ op: 'dashboard' }),
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(res.status, status);
  const body = await res.json();
  if (status === 200) assert.deepEqual(body.result.server, { state: 'paired' });
  stats.requests++;
  stats.maxMs = Math.max(stats.maxMs, Date.now() - t);
}
try {
  await boot();
  await key.update('fixture-key');
  for (let i = 0; i < 4; i++) clients.push(await pair(i));
  let pending = gateway.devices.start(origin);
  let nextFlush = Date.now() + 60000;
  while (Date.now() < until) {
    await Promise.all(clients.map((c) => poll(c)));
    stats.rounds++;
    if (Date.now() >= nextFlush) {
      gateway.devices.flush();
      nextFlush = Date.now() + 60000;
      report();
    }
    if (Date.now() > pending.expiresAt) {
      assert.equal((await redeem(pending.code, 'expired-client')).status, 400);
      stats.expired++;
      const old = clients.shift();
      gateway.devices.revoke(old.cookie.split('=')[1].split('.')[0]);
      await poll(old, 401);
      stats.revocations++;
      clients.push(await pair(stats.revocations + 3));
      assert.equal(gateway.devices.list().length, 4);
      if (stats.expired % 2 === 0) {
        await gateway.close();
        await boot();
        await poll(clients[0], 403);
        clients = await Promise.all(clients.map((c) => page(c.cookie)));
        stats.restarts++;
      }
      pending = gateway.devices.start(origin);
    }
    await delay(Math.min(6000, Math.max(0, until - Date.now())));
  }
  report();
  console.log('PASS');
} finally {
  try {
    await gateway?.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
