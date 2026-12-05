// The gateway's run is a number it counts up on every start, kept in the plugin data folder, so the
// app can order homes and write answers by (run, version) across restarts, whatever the clock does.
// All data is made up.
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createMobileGatewayPlugin } from '../src/index.ts';
import { DeviceRegistry } from '../src/pairing/devices.ts';
import { nextRun } from '../src/state/run-counter.ts';
import { startFakeUpstream } from './fake-upstream.ts';
import { memoryStorage, silentLog } from './helpers.ts';
import { call } from './https-client.ts';

test('a fresh data folder starts at run 1, every start counts up by one, and the file is replaced whole', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mg-run-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.equal(await nextRun(dir), 1);
  assert.equal(await nextRun(dir), 2);
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'run.json'), 'utf8')), { run: 2 });
  assert.deepEqual(await readdir(dir), ['run.json']); // no temporary file left behind
});

test('a run that cannot be counted fails the start: an unwritable folder, or a run file that is not a run', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mg-run-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const notAFolder = join(dir, 'file');
  await writeFile(notAFolder, 'x');
  await assert.rejects(nextRun(notAFolder));
  await writeFile(join(dir, 'run.json'), '{"run": "three"}');
  await assert.rejects(nextRun(dir));
});

test('starts on one data folder count runs up, config refreshes included, with the clock going back; homes and writes carry the number', async (t) => {
  const upstream = await startFakeUpstream({
    cats: [],
    threads: [{ id: 'thread_demo_a', title: '示例 A', lastActiveAt: Date.now(), labels: [] }],
    messages: new Map(),
    executions: [],
    groups: [],
    cancel: () => ({ status: 200, body: {} }),
  });
  const dataPath = await mkdtemp(join(tmpdir(), 'mg-run-'));
  const fresh = await mkdtemp(join(tmpdir(), 'mg-run-'));
  t.after(async () => {
    await upstream.close();
    await rm(dataPath, { recursive: true, force: true });
    await rm(fresh, { recursive: true, force: true });
  });
  let clock = Date.now();
  const storage = memoryStorage();
  const host = (path: string) => ({ dataPath: path, storage, config: { get: async () => undefined }, log: silentLog });
  const definition = createMobileGatewayPlugin({ upstreamBase: upstream.url, webBase: upstream.url, bindHost: '127.0.0.1', listenPort: 0, now: () => clock }).create();
  const portOf = async (path: string) => {
    const rows = (await definition.settings(host(path)).actions['mobile.devices']!({})) as any;
    return Number(/:(\d+)$|端口 (\d+)/.exec(rows.data.rows[0].detail)!.slice(1).find(Boolean));
  };
  const first = await definition.start(host(dataPath));
  const { code } = await new DeviceRegistry(storage).createPairCode();
  const key = (await call(await portOf(dataPath), 'POST', '/v1/pair', { body: { code, deviceName: '示例 iPhone', platform: 'ios' } })).body.deviceKey as string;
  const home = async (path: string) => (await call(await portOf(path), 'GET', '/v1/home', { key })).body;
  assert.equal((await home(dataPath)).run, 1);
  const pin = await call(await portOf(dataPath), 'PUT', '/v1/conversations/thread_demo_a/home', { key, body: { onHome: true } });
  assert.equal(pin.body.run, 1);

  clock -= 3_600_000; // the Mac's clock went back an hour
  await first.configRefresh(); // the configured port differs from the test's random one: a restart
  assert.equal((await home(dataPath)).run, 2);
  await first.stop();
  const second = await definition.start(host(dataPath));
  assert.equal((await home(dataPath)).run, 3);
  await second.stop();

  const other = await definition.start(host(fresh)); // a wiped folder: new certificate, pair again, run 1
  assert.equal(JSON.parse(await readFile(join(fresh, 'run.json'), 'utf8')).run, 1);
  await other.stop();
});
