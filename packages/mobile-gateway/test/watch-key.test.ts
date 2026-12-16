import assert from 'node:assert/strict';
import test from 'node:test';
import { DeviceRegistry, WatchPairingRejected } from '../src/pairing/devices.ts';
import { memoryStorage } from './helpers.ts';
import { call } from './https-client.ts';
import { boot, state } from './integration-world.ts';

// A watch cannot scan the pairing QR: the paired phone asks the gateway for a key of the watch's own and
// hands it over. Everything here is made up: the repository is public.

async function phoneOn(registry: DeviceRegistry, name = '示例 iPhone') {
  const { code } = await registry.createPairCode();
  return registry.pair({ code, deviceName: name, platform: 'ios' });
}

test('a paired phone gets a key of the watch own; it authenticates as a watch the phone paired', async () => {
  const registry = new DeviceRegistry(memoryStorage());
  const phone = await phoneOn(registry);
  const watch = await registry.pairWatch({ phoneId: phone.device.deviceId, deviceName: '示例 Apple Watch' });
  assert.match(watch.deviceKey, /^mgk_[0-9a-f]{48}$/);
  assert.notEqual(watch.deviceKey, phone.deviceKey);
  assert.deepEqual(watch.replaced, []);
  const seen = await registry.authenticate(watch.deviceKey);
  assert.deepEqual([seen?.deviceId, seen?.platform, seen?.pairedBy, seen?.name], [watch.device.deviceId, 'watchos', phone.device.deviceId, '示例 Apple Watch']);
  assert.equal((await registry.authenticate(phone.deviceKey))?.deviceId, phone.device.deviceId, 'the phone keeps its own key');
});

test('pairing the watch again from the same phone replaces the key it handed out before', async () => {
  const registry = new DeviceRegistry(memoryStorage());
  const phone = await phoneOn(registry);
  const first = await registry.pairWatch({ phoneId: phone.device.deviceId, deviceName: 'watch' });
  const second = await registry.pairWatch({ phoneId: phone.device.deviceId, deviceName: 'watch' });
  assert.deepEqual(second.replaced, [first.device.deviceId]);
  assert.equal(await registry.authenticate(first.deviceKey), null);
  assert.equal(registry.isRevoked(first.device.deviceId), true);
  assert.equal((await registry.authenticate(second.deviceKey))?.deviceId, second.device.deviceId);
  assert.deepEqual((await registry.list()).map((d) => d.platform).sort(), ['ios', 'watchos']);
});

test('revoking the phone revokes the watch it paired; revoking the watch leaves the phone', async () => {
  const registry = new DeviceRegistry(memoryStorage());
  const phone = await phoneOn(registry);
  const other = await phoneOn(registry, '另一台 iPhone');
  const watch = await registry.pairWatch({ phoneId: phone.device.deviceId, deviceName: 'watch' });
  const otherWatch = await registry.pairWatch({ phoneId: other.device.deviceId, deviceName: 'watch 2' });

  assert.deepEqual(await registry.revoke(otherWatch.device.deviceId), [otherWatch.device.deviceId]);
  assert.equal((await registry.authenticate(other.deviceKey))?.deviceId, other.device.deviceId);

  assert.deepEqual((await registry.revoke(phone.device.deviceId)).sort(), [phone.device.deviceId, watch.device.deviceId].sort());
  assert.equal(await registry.authenticate(watch.deviceKey), null);
  assert.equal(registry.isRevoked(watch.device.deviceId), true);
  assert.deepEqual(await registry.revoke(phone.device.deviceId), [], 'nothing left to revoke');
});

test('only a phone still on the list can hand out a watch key', async () => {
  const registry = new DeviceRegistry(memoryStorage());
  const phone = await phoneOn(registry);
  const watch = await registry.pairWatch({ phoneId: phone.device.deviceId, deviceName: 'watch' });
  await assert.rejects(registry.pairWatch({ phoneId: watch.device.deviceId, deviceName: 'watch' }), (e: unknown) => e instanceof WatchPairingRejected && e.code === 'phone_only');
  await registry.revoke(phone.device.deviceId);
  await assert.rejects(registry.pairWatch({ phoneId: phone.device.deviceId, deviceName: 'watch' }), (e: unknown) => e instanceof WatchPairingRejected && e.code === 'device_unknown');
  assert.deepEqual(await registry.list(), [], 'a refused request leaves no device behind');
});

test('POST /v1/devices/watch: the phone gets the watch key; the settings page lists and revokes them together', async (t) => {
  const g = await boot(state());
  t.after(g.close);
  const phone = await phoneOn(new DeviceRegistry(g.storage));

  const missing = await call(g.port, 'POST', '/v1/devices/watch', { key: phone.deviceKey, body: {} });
  assert.deepEqual([missing.status, missing.body.code], [400, 'bad_request']);
  const ok = await call(g.port, 'POST', '/v1/devices/watch', { key: phone.deviceKey, body: { deviceName: '示例 Apple Watch' } });
  assert.equal(ok.status, 200);
  assert.deepEqual(Object.keys(ok.body).sort(), ['deviceId', 'deviceKey']);
  const watchKey: string = ok.body.deviceKey;
  assert.equal((await call(g.port, 'GET', '/v1/home', { key: watchKey })).status, 200);

  const fromWatch = await call(g.port, 'POST', '/v1/devices/watch', { key: watchKey, body: { deviceName: 'x' } });
  assert.deepEqual([fromWatch.status, fromWatch.body.code], [403, 'phone_only']);

  const rows = ((await g.settings.actions['mobile.devices']!({})) as any).data.rows;
  const watchRow = rows.find((r: any) => r.key === ok.body.deviceId);
  const phoneRow = rows.find((r: any) => r.key === phone.device.deviceId);
  assert.match(watchRow.detail, /^Apple Watch · /);
  assert.match(watchRow.actions[0].confirm, /iPhone 上重新/);
  assert.match(phoneRow.actions[0].confirm, /手表的钥匙也一起作废/);

  await g.settings.actions['mobile.revoke']!({ input: { deviceId: phone.device.deviceId } });
  const after = await call(g.port, 'GET', '/v1/home', { key: watchKey });
  assert.deepEqual([after.status, after.body.code], [401, 'device_unknown']);
});
