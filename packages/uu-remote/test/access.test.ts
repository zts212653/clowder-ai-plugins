import { request } from 'node:http';
import { openDevices } from '../runtime/access/devices.js';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAccess } from '../runtime/access/index.js';
import { createGateway } from '../runtime/access/gateway.js';
import { mobileDashboard, workspaceEntry } from '../runtime/access/workspace.js';
import { accessKey } from '../runtime/access/access-key.js';
import { channels } from '../runtime/access/channels.js';
import { sshCommand, publicHost, nginxSites, caddySites } from '../runtime/access/server.js';
import { hostname } from '../runtime/access/cloudflare-zone.js';
import { createUuRemotePlugin } from '../runtime/index.js';

function temp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'clowder-access-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
async function setup(t: TestContext) {
  const dir = temp(t);
  const home = { dir };
  const key = accessKey(home, join(dir, 'key.json'));
  const calls: string[] = [];
  const service = {
    async dispatchRpc(op: string) {
      calls.push(op);
      return { server: { nativeConsoleUrl: 'private' }, threads: [] };
    },
  };
  const gateway = createGateway(
    home,
    fileURLToPath(new URL('../runtime/access/', import.meta.url)),
    workspaceEntry(service, 'css', 'js'),
    {
      deviceFile: join(dir, 'devices.json'),
      key,
      changed() {},
    },
  );
  t.after(async () => {
    await gateway.close();
  });
  const origin = await gateway.listen(0);
  gateway.publish(origin);
  const devices = gateway.devices;
  const pair = (code: string, extra = {}) =>
    fetch(origin + '/api/pair', {
      method: 'POST',
      headers: { origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, ...extra }),
    });
  const authorize = async () => {
    const res = await pair(devices.start(origin).code);
    assert.equal(res.status, 200);
    const cookie = res.headers.get('set-cookie')!.split(';')[0];
    const page = await fetch(origin + '/', { headers: { cookie } });
    const csrf = (await page.text()).match(/data-csrf="([^"]+)"/)![1];
    return { cookie, origin, 'x-uu-remote-csrf': csrf };
  };
  return { devices, gateway, dir, key, calls, origin, pair, authorize };
}

test('fresh install is closed, validates management inputs and isolates the owner panel', async (t) => {
  const host = {
    dataPath: temp(t),
    log() {},
    pluginInstanceId: 'fixture',
    secrets: { get: async () => undefined },
    config: { get: async () => undefined },
  };
  const access = createAccess(host, {}, '', '');
  await access.restore();
  const state = await access.request('access-status');
  assert.equal(state.active, false);
  assert.equal(state.origin, undefined);
  await assert.rejects(access.request('access-pair'));
  for (const port of [-1, 1, 3003, 6379, 65536, '48126'])
    await assert.rejects(access.request('access-configure', { port }));
  for (const kind of ['lan', 'server', 'named']) await assert.rejects(access.request('access-start', { kind }));
  await assert.rejects(access.request('access-start', { kind: 'lan', address: '0.0.0.0', confirmed: true }));
  await assert.rejects(access.request('access-deploy', { command: 'ssh example' }));
  await access.close();
  await assert.rejects(access.request('access-status'));
  const plugin = createUuRemotePlugin({ listenPort: 0, sessionSettler: false, platform: 'linux' }).create();
  const started = await plugin.start(host);
  t.after(() => started.stop());
  const panel = started.actions['uu-remote.panel'];
  const input = { request: { method: 'POST', path: 'panel/rpc', body: { op: 'access-status' } } };
  await assert.rejects(panel(input, null, {}));
  await assert.rejects(panel(input, null, { kind: 'owner-http-request', pluginInstanceId: 'other' }));
  let checked = false;
  const response = await panel(input, null, {
    kind: 'owner-http-request',
    pluginInstanceId: 'fixture',
    assertCurrent() {
      checked = true;
    },
  });
  assert.equal(checked, true);
  let data = '';
  for await (const chunk of response.body) data += chunk;
  assert.equal(JSON.parse(data).result.active, false);
});

test('pair page, app icons and manifest are public, workspace is private', async (t) => {
  const { origin } = await setup(t);
  const res = await fetch(origin + '/', { redirect: 'manual' });
  assert.equal(res.headers.get('location'), '/pair');
  for (const path of [
    'pair',
    'pair.js',
    'manifest.webmanifest',
    'favicon.svg',
    'apple-touch-icon.png',
    'icon-192.png',
    'icon-512.png',
    'access.css',
    'sw.js',
  ]) {
    const asset = await fetch(origin + '/' + path);
    assert.equal(asset.status, 200, path);
    assert.ok((await asset.arrayBuffer()).byteLength > 100);
  }
  for (const path of ['remote/app.js', 'remote/api/rpc', 'api/remote', 'api/devices', 'channel.json', 'devices.json']) {
    assert.equal((await fetch(origin + '/' + path)).status, 401);
  }
});

test('QR contains URL only, code has a five-attempt limit and one redemption', async (t) => {
  const { origin, pair, devices } = await setup(t);
  const first = devices.start(origin);
  assert.equal(first.url, origin + '/pair');
  assert.ok(!decodeURIComponent(first.qr).includes(first.code));
  assert.match(first.code, /^[A-HJ-NP-Z2-9]{8}$/);
  for (let i = 0; i < 5; i++) assert.equal((await pair('invalid')).status, 400);
  assert.equal((await pair(first.code)).status, 400);
  const second = devices.start(origin);
  const attempts = await Promise.all([pair(second.code), pair(second.code)]);
  assert.deepEqual(attempts.map((r) => r.status).sort(), [200, 400]);
  assert.equal(devices.list().length, 1);
  assert.equal(devices.pendingId(), undefined);
});

test('optional key uses a digest, re-pair replaces a browser, credential binds to origin and is revocable', async (t) => {
  const { key, dir, origin, devices, pair } = await setup(t);
  await key.update('passphrase');
  assert.ok(!readFileSync(join(dir, 'key.json'), 'utf8').includes('passphrase'));
  assert.match(await (await fetch(origin + '/pair')).text(), /data-key="true"/);
  const token = devices.start(origin);
  assert.equal((await pair(token.code)).status, 400);
  const browser = { key: 'passphrase', clientId: 'test-browser', name: 'Phone' };
  const success = await pair(token.code, browser);
  const cookie = success.headers.get('set-cookie')!;
  assert.match(cookie, /HttpOnly; SameSite=Strict/);
  assert.doesNotMatch(cookie, /Secure/);
  const credential = cookie.split(';')[0].split('=')[1];
  assert.equal(await devices.authenticate('https://other.example', credential), undefined);
  assert.equal(await devices.authenticate(origin, credential), devices.list()[0].id);
  assert.ok(!readFileSync(join(dir, 'devices.json'), 'utf8').includes(credential.split('.')[1]));
  assert.ok(!JSON.stringify(devices.list()).includes('hash'));
  const again = await pair(devices.start(origin).code, browser);
  assert.equal(devices.list().length, 1);
  assert.equal(await devices.authenticate(origin, credential), undefined);
  devices.revoke(devices.list()[0].id);
  const page = await fetch(origin + '/remote/app.js', { headers: { cookie: again.headers.get('set-cookie')! } });
  assert.equal(page.status, 401);
});

test('paired sessions can use workbench operations only, with origin and CSRF checks', async (t) => {
  const { origin, authorize, calls, devices } = await setup(t);
  const auth = await authorize();
  const rpc = (op: string, fields = {}) =>
    fetch(origin + '/remote/api/rpc', {
      method: 'POST',
      headers: { ...auth, ...fields },
      body: JSON.stringify({ op }),
    });
  for (const op of [
    'access-start',
    'access-pair',
    'access-key',
    'onboarding-wechat-test',
    'display-probe',
    'focus-window',
    'touch-keyboard',
    'ime-query',
  ]) {
    assert.equal((await rpc(op)).status, 403);
  }
  assert.equal((await rpc('send', { origin: 'https://other.example' })).status, 403);
  assert.equal((await rpc('send', { 'x-uu-remote-csrf': 'invalid' })).status, 403);
  assert.deepEqual(calls, []);
  const dash = await rpc('dashboard');
  assert.doesNotMatch(await dash.text(), /private/);
  assert.equal((await rpc('send')).status, 200);
  assert.deepEqual(calls, ['dashboard', 'send']);
  devices.revoke(devices.list()[0].id);
  assert.equal((await rpc('send')).status, 401);
});

test('rotating the published origin invalidates in-flight pairings and rejects old Host', async (t) => {
  const { origin, devices, gateway } = await setup(t);
  const token = devices.start(origin);
  const pending = devices.pair(origin, token.code, 'Browser', async () => true);
  gateway.publish('https://cats.example');
  assert.equal(await pending, undefined);
  assert.equal((await fetch(origin + '/pair')).status, 403);
  assert.equal(devices.list().length, 0);
});

test('server mode accepts only SSH destinations and parses HTTPS proxies', () => {
  assert.deepEqual(sshCommand('ssh -p 2222 user@my-server'), ['-p', '2222', 'user@my-server']);
  for (const cmd of ['ssh -o X host', 'ssh host cmd', 'ssh -R 1 host', 'ssh -p 70000 host', 'ssh host;', 'ssh -V'])
    assert.throws(() => sshCommand(cmd));
  assert.equal(publicHost('Cats.Example:8443', hostname), 'cats.example:8443');
  assert.throws(() => publicHost('127.0.0.1', hostname));
  assert.deepEqual(
    nginxSites(
      'server { listen 443 ssl; server_name cats.example; location / { proxy_pass http://127.0.0.1:18080; } }',
    ),
    [{ host: 'cats.example', port: 443, upstream: 18080 }],
  );
  assert.deepEqual(caddySites({}), []);
});

test('channel persists a configured port across restarts without opening a listener', async (t) => {
  const dir = temp(t);
  const driver = () =>
    channels(
      { dir },
      dir,
      {
        listen() {
          assert.fail('unexpected listener');
        },
      },
      () => {},
    );
  await driver().configure(48000);
  const restored = driver();
  await restored.restore();
  assert.equal(restored.status().port, 48000);
  assert.equal(restored.status().active, false);
});

test('HTTPS gateway checks the external authority, emits secure cookies and accepts only self-revocation', async (t) => {
  const { gateway, devices, origin } = await setup(t);
  const external = 'https://cats.example:8443';
  gateway.publish(external);
  const { code } = devices.start(external);
  // Transport stays on the fixture's own loopback socket. Only Host and Origin simulate the HTTPS proxy.
  function send(path: string, headers: Record<string, string> = {}, data: object = {}) {
    return new Promise<{ status: number; cookie?: string }>((resolve, reject) => {
      const req = request(
        origin + path,
        { method: 'POST', headers: { host: 'cats.example:8443', origin: external, ...headers } },
        (res) => {
          res.resume();
          res.on('end', () => resolve({ status: res.statusCode!, cookie: res.headers['set-cookie']?.[0] }));
        },
      );
      req.on('error', reject);
      req.end(JSON.stringify(data));
    });
  }
  assert.equal((await send('/api/pair', { host: 'other.example' }, { code })).status, 403);
  assert.equal((await send('/api/pair', { origin: 'https://other.example' }, { code })).status, 403);
  assert.equal((await send('/api/pair', {}, { code, key: 'a'.repeat(3000) })).status, 413);
  const result = await send('/api/pair', {}, { code });
  assert.match(result.cookie!, /; Secure;/);
  const cookie = result.cookie!.split(';')[0];
  const second = await send('/api/pair', {}, {});
  assert.equal(second.status, 400);
  await send('/api/pair', {}, { code: devices.start(external).code });
  const other = devices.list()[1].id;
  assert.equal((await send('/api/unpair', { cookie })).status, 403);
  const end = await send('/api/unpair', { cookie, 'x-clowder-unpair': 'self' }, { id: other });
  assert.equal(end.status, 200);
  assert.match(end.cookie!, /Max-Age=0/);
  assert.deepEqual(
    devices.list().map((d) => d.id),
    [other],
  );
  assert.equal((await send('/api/unpair', { cookie, 'x-clowder-unpair': 'self' })).status, 401);
});

test('cold restart preserves digest and revocation, but not an unused code', async (t) => {
  const dir = temp(t);
  const open = () =>
    openDevices(
      { dir },
      join(dir, 'devices.json'),
      () => {},
      () => {},
    );
  const devices = open(),
    origin = 'https://cats.example';
  const { id, credential } = await devices.pair(origin, devices.start(origin).code, 'mobile', async () => true);
  const unused = devices.start(origin);
  const restored = open();
  assert.equal(await restored.authenticate(origin, credential), id);
  assert.equal(await restored.pair(origin, unused.code, 'another', async () => true), undefined);
  restored.revoke(id);
  assert.equal(await open().authenticate(origin, credential), undefined);
});

test('a code expires after five minutes, and an inactive browser after ninety days', async (t) => {
  const dir = temp(t);
  const devices = openDevices(
    { dir },
    join(dir, 'devices.json'),
    () => {},
    () => {},
  );
  const clock = t.mock.method(Date, 'now', () => 1_000_000);
  const origin = 'https://cats.example';
  const paired = await devices.pair(origin, devices.start(origin).code, 'mobile', async () => true);
  const code = devices.start(origin).code;
  clock.mock.mockImplementation(() => 1_300_000);
  assert.equal(devices.pendingId(), undefined);
  assert.equal(await devices.pair(origin, code, 'phone', async () => true), undefined);
  clock.mock.mockImplementation(() => 1_000_000 + 90 * 86400000);
  assert.equal(await devices.authenticate(origin, paired.credential), undefined);
  assert.deepEqual(devices.list(), []);
});

test('passphrase changes persist without exposing the digest', async (t) => {
  const dir = temp(t);
  const access = createAccess({ dataPath: dir, log() {} }, {}, '', '');
  try {
    const state = await access.request('access-key', { key: 'private-passphrase' });
    assert.equal(state.protected, true);
    assert.doesNotMatch(JSON.stringify(state), /passphrase|salt|digest/);
    assert.equal((await access.request('access-clear-key')).protected, false);
  } finally {
    await access.close();
  }
  const reopened = createAccess({ dataPath: dir, log() {} }, {}, '', '');
  assert.equal(reopened.status().protected, false);
  await reopened.close();
});

test('mobile polling deduplicates avatar data, skips unchanged snapshots and refreshes changed assets', () => {
  const avatarDataUrl = 'data:image/png;base64,' + 'A'.repeat(100000);
  const input = {
    server: { nativeConsoleUrl: 'private' },
    cats: [{ catId: 'a', avatarDataUrl }],
    activeThread: { messages: Array.from({ length: 20 }, (_, id) => ({ id, catId: 'a', avatarDataUrl })) },
  };
  const first = mobileDashboard(input);
  assert.equal(first.avatars.length, 1);
  assert.equal(first.activeThread.messages[19].avatarIndex, 0);
  assert.ok(JSON.stringify(first).length < 110000);
  assert.ok(JSON.stringify(input).length > 2000000);
  const same = mobileDashboard(input, first);
  assert.deepEqual(same, { unchanged: true });
  const changed = mobileDashboard({ ...input, counts: { decisions: 1 } }, first);
  assert.notEqual(changed.snapshot, first.snapshot);
  assert.equal(changed.avatars, undefined);
  const newAsset = mobileDashboard(
    { ...input, cats: [{ catId: 'b', avatarDataUrl: 'data:image/png;base64,test' }] },
    changed,
  );
  assert.equal(newAsset.avatars.length, 2);
  assert.notEqual(newAsset.avatarRevision, first.avatarRevision);
});
