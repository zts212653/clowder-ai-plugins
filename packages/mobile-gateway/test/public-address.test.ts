import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { configuredPublicHost, lanAddresses, listenHost } from '../src/gateway.ts';
import { createMobileGatewayPlugin } from '../src/index.ts';
import { pairUrl } from '../src/settings.ts';
import { memoryStorage, silentLog } from './helpers.ts';
import { call } from './https-client.ts';

const read = (value: unknown) => configuredPublicHost({ get: async (key: string) => (key === 'publicAddress' ? value : undefined) });

test('the public address is a plain DNS name; a pasted https URL is read as its name', async () => {
  assert.deepEqual(await read(undefined), { host: null });
  assert.deepEqual(await read(''), { host: null });
  assert.deepEqual(await read('   '), { host: null });
  assert.deepEqual(await read('Mobile.Example.com'), { host: 'mobile.example.com' });
  assert.deepEqual(await read(' https://mobile.example.com/ '), { host: 'mobile.example.com' });
  for (const bad of ['http://mobile.example.com', 'mobile', 'mobile.example.com/v1', 'mobile.example.com:443', '192.168.1.20', '-x.example.com', 'a b.example.com']) {
    const result = await read(bad);
    assert.ok('error' in result, `${bad} is refused`);
  }
});

test('behind a tunnel the gateway listens on this Mac only', () => {
  assert.equal(listenHost('mobile.example.com'), '127.0.0.1');
  assert.equal(listenHost(null), '0.0.0.0');
});

test('the pairing QR behind a tunnel names the public host instead of the LAN name and address', () => {
  const url = pairUrl({ publicHost: 'mobile.example.com', port: 48124, fingerprint: 'ab'.repeat(32), code: 'Zx9-_q' });
  const parsed = new URL(url);
  assert.equal(parsed.protocol, 'catcafe:');
  assert.equal(parsed.host, 'pair');
  assert.deepEqual(Object.fromEntries(parsed.searchParams), { v: '1', pub: 'mobile.example.com', p: '48124', fp: 'ab'.repeat(32), c: 'Zx9-_q' });
});

/** Whether a plain TCP connection to `host:port` is accepted. */
function reachable(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    socket.setTimeout(2000);
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
    socket.once('timeout', () => {
      socket.destroy();
      resolve(false);
    });
  });
}

async function startWith(config: Map<string, unknown>) {
  const dataPath = await mkdtemp(join(tmpdir(), 'mg-public-'));
  const host = { dataPath, storage: memoryStorage(), config: { get: async (key: string) => config.get(key) }, log: silentLog };
  // No bindHost: the gateway picks where to listen from its settings, as in production.
  const definition = createMobileGatewayPlugin({ upstreamBase: 'http://127.0.0.1:9', listenPort: 0 }).create();
  const activation = await definition.start(host);
  const settings = definition.settings(host);
  const gatewayRow = async () => ((await settings.actions['mobile.devices']!({})) as any).data.rows[0];
  return {
    activation,
    settings,
    gatewayRow,
    async port(): Promise<number> {
      const match = /(\d+) 端口|:(\d+)$/.exec((await gatewayRow()).detail);
      assert.ok(match, 'the gateway row names its port');
      return Number(match[1] ?? match[2]);
    },
    async close() {
      await activation.stop();
      await rm(dataPath, { recursive: true, force: true });
    },
  };
}

test('with a public address the gateway answers on this Mac but not on its LAN address; without one it answers on both', async (t) => {
  const lan = lanAddresses()[0];
  const tunnel = await startWith(new Map([['publicAddress', 'mobile.example.com']]));
  try {
    const row = await tunnel.gatewayRow();
    assert.equal(row.label, '网关在运行');
    assert.match(row.detail, /^https:\/\/mobile\.example\.com（经隧道/);
    const port = await tunnel.port();
    assert.equal((await call(port, 'GET', '/v1/home')).status, 401, 'unpaired calls are refused through the tunnel too');
    if (lan) assert.equal(await reachable(lan, port), false, 'nothing answers on the LAN address');
    const pair = (await tunnel.settings.actions['mobile.pair']!({})) as any;
    assert.equal(pair.render, 'img');
  } finally {
    await tunnel.close();
  }
  if (!lan) return t.skip('this machine has no LAN address to compare with');
  const local = await startWith(new Map());
  try {
    const port = await local.port();
    assert.equal(await reachable(lan, port), true, 'on the LAN form the gateway answers on the LAN address');
  } finally {
    await local.close();
  }
});

test('a public address that is not a DNS name keeps the gateway off and is shown on the settings page', async () => {
  const bad = await startWith(new Map([['publicAddress', 'http://mobile.example.com']]));
  try {
    const row = await bad.gatewayRow();
    assert.equal(row.label, '网关没启动');
    assert.match(row.detail, /外网地址/);
    const pair = (await bad.settings.actions['mobile.pair']!({})) as any;
    assert.equal(pair.render, 'text');
    assert.match(pair.data, /外网地址/);
  } finally {
    await bad.close();
  }
});

test('a settings read that fails keeps a tunnel gateway from widening to the LAN', async () => {
  assert.ok('error' in (await configuredPublicHost({ get: async () => Promise.reject(new Error('storage unavailable')) })));
  const config = new Map<string, unknown>([['publicAddress', 'mobile.example.com']]);
  const lan = lanAddresses()[0];
  let failing = false;
  const dataPath = await mkdtemp(join(tmpdir(), 'mg-public-'));
  const host = {
    dataPath,
    storage: memoryStorage(),
    config: { get: async (key: string) => (failing && key === 'publicAddress' ? Promise.reject(new Error('storage unavailable')) : config.get(key)) },
    log: silentLog,
  };
  const definition = createMobileGatewayPlugin({ upstreamBase: 'http://127.0.0.1:9', listenPort: 0 }).create();
  const activation = (await definition.start(host)) as any;
  try {
    const row = async () => ((await definition.settings(host).actions['mobile.devices']!({})) as any).data.rows[0];
    const port = Number(/(\d+) 端口/.exec((await row()).detail)?.[1]);
    failing = true;
    await activation.configRefresh();
    const after = await row();
    assert.equal(after.label, '网关没启动', 'a failed read stops the gateway instead of reopening it on the LAN');
    assert.match(after.detail, /外网地址/);
    if (lan) assert.equal(await reachable(lan, port), false);
  } finally {
    await activation.stop();
    await rm(dataPath, { recursive: true, force: true });
  }
});

test('changing the public address restarts the gateway on the new terms', async () => {
  const config = new Map<string, unknown>();
  const gateway = await startWith(config);
  try {
    assert.doesNotMatch((await gateway.gatewayRow()).detail, /经隧道/);
    config.set('publicAddress', 'mobile.example.com');
    await (gateway.activation as any).configRefresh();
    assert.match((await gateway.gatewayRow()).detail, /^https:\/\/mobile\.example\.com/);
    config.set('publicAddress', '');
    await (gateway.activation as any).configRefresh();
    assert.doesNotMatch((await gateway.gatewayRow()).detail, /经隧道/);
  } finally {
    await gateway.close();
  }
});
