// Revoke races at the HTTP boundary (review of PR 263): a key check or a request body that is still
// in flight when the device is revoked must not leave a stream attached or a focus written.
// All data is made up.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createMobileGatewayPlugin } from '../src/index.ts';
import { DeviceRegistry, DEVICES_KEY } from '../src/pairing/devices.ts';
import { startFakeUpstream } from './fake-upstream.ts';
import { memoryStorage, silentLog } from './helpers.ts';
import { call, until } from './https-client.ts';

const QUIET = 'thread_demo_quiet';

async function boot() {
  const upstream = await startFakeUpstream({
    cats: [{ id: 'opus55', nickname: '宪宪', variantLabel: 'Opus 5.5' }],
    threads: [{ id: QUIET, title: '示例：没人说话的线', lastActiveAt: Date.now() - 40 * 86_400_000, participants: ['opus55'] }],
    messages: new Map(),
    executions: [],
    groups: [],
    decisions: [],
    cancel: () => ({ status: 200, body: {} }),
  });
  const dataPath = await mkdtemp(join(tmpdir(), 'mg-race-'));
  const storage = memoryStorage();
  const host = { dataPath, storage, config: { get: async () => undefined }, log: silentLog };
  const definition = createMobileGatewayPlugin({ upstreamBase: upstream.url, webBase: upstream.url, bindHost: '127.0.0.1', listenPort: 0 }).create();
  const settings = definition.settings(host);
  const activation = await definition.start(host);
  const rows = (await settings.actions['mobile.devices']!({})) as any;
  const port = Number(/:(\d+)$|端口 (\d+)/.exec(rows.data.rows[0].detail)!.slice(1).find(Boolean));
  await until(async () => (await call(port, 'GET', '/v1/home')).status === 401); // listening
  const pair = async () => {
    const { code } = await new DeviceRegistry(storage).createPairCode();
    return (await call(port, 'POST', '/v1/pair', { body: { code, deviceName: '示例 iPhone', platform: 'ios' } })).body as { deviceId: string; deviceKey: string };
  };
  const revoke = (deviceId: string) => settings.actions['mobile.revoke']!({ input: { deviceId } });
  /** Hold the next read of the device list; it answers with the list as it was when armed. */
  const holdNextDeviceRead = async () => {
    const snapshot = await storage.get(DEVICES_KEY);
    const realGet = storage.get.bind(storage);
    let release!: () => void;
    let entered!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const reached = new Promise<void>((r) => (entered = r));
    let armed = true;
    storage.get = async (key: string) => {
      if (key === DEVICES_KEY && armed) {
        armed = false;
        entered();
        await held;
        return structuredClone(snapshot);
      }
      return realGet(key);
    };
    return { reached, release };
  };
  const close = async () => {
    await activation.stop();
    await upstream.close();
    await rm(dataPath, { recursive: true, force: true });
  };
  return { port, upstream, pair, revoke, holdNextDeviceRead, close };
}

test('an event stream whose key check was mid-read when the device was revoked is refused, not attached', { timeout: 20_000 }, async (t) => {
  const g = await boot();
  t.after(g.close);
  const { deviceId, deviceKey } = await g.pair(); // pairing empties the key cache: the next check reads storage
  const hold = await g.holdNextDeviceRead();
  const pending = call(g.port, 'GET', '/v1/events', { key: deviceKey });
  await hold.reached;
  await g.revoke(deviceId);
  hold.release(); // the read returns the list from before the revoke
  // An attached stream answers 200 and never ends; the refusal ends at once.
  const res = await Promise.race([
    pending,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('the revoked device got a stream attached')), 3000).unref()),
  ]);
  assert.deepEqual([res.status, res.body.code], [401, 'device_unknown']);
});

test('a focus whose body arrived after the device was revoked is refused and not written', { timeout: 20_000 }, async (t) => {
  const g = await boot();
  t.after(g.close);
  const { deviceId, deviceKey } = await g.pair();
  const body = Buffer.from(JSON.stringify({ conversationId: QUIET }));
  const response = new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port: g.port,
        method: 'POST',
        path: '/v1/focus',
        rejectUnauthorized: false,
        agent: false,
        headers: { authorization: `Bearer ${deviceKey}`, 'content-type': 'application/json', 'content-length': body.length },
      },
      (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) }));
      },
    );
    req.on('error', reject);
    req.flushHeaders();
    // Let the key check pass and the handler start waiting for the body, then revoke, then send it.
    setTimeout(async () => {
      await g.revoke(deviceId);
      req.end(body);
    }, 300);
  });
  const res = await response;
  assert.deepEqual([res.status, res.body.code], [401, 'device_unknown']);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(await g.upstream.roomSize(`thread:${QUIET}`), 0, 'the focus was not written, so its room was never joined');
});
