import assert from 'node:assert/strict';
import { X509Certificate, createHash } from 'node:crypto';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DeviceRegistry, DEVICES_KEY, sha256 } from '../src/pairing/devices.ts';
import { SseHub } from '../src/sse/hub.ts';
import { ensureCertificate } from '../src/tls/cert-store.ts';
import { createSelfSignedCertificate } from '../src/tls/x509.ts';
import { memoryStorage, parseSse } from './helpers.ts';

class FakeResponse extends EventEmitter {
  text = '';
  status = 0;
  ended = false;
  writeHead(status: number) {
    this.status = status;
    return this;
  }
  write(chunk: string) {
    this.text += chunk;
    return true;
  }
  end() {
    this.ended = true;
    this.emit('close');
  }
}

function hub(focus: Record<string, string | null> = {}) {
  return new SseHub({ startId: 100, pingMs: 60_000, focusOf: (d) => focus[d] ?? null });
}

test('events carry increasing ids and a reconnect with Last-Event-ID resumes after it', () => {
  const h = hub();
  const first = new FakeResponse();
  h.attach(first as never, 'dev_a', undefined);
  const a = h.publish('status', { n: 1 });
  h.publish('home', { n: 2 });
  h.publish('message', { n: 3 });
  assert.deepEqual(parseSse(first.text).filter((e) => e.event).map((e) => [Number(e.id), e.event]), [
    [100, 'status'],
    [101, 'home'],
    [102, 'message'],
  ]);
  const resumed = new FakeResponse();
  h.attach(resumed as never, 'dev_a', String(a));
  assert.deepEqual(parseSse(resumed.text).filter((e) => e.event).map((e) => e.data.n), [2, 3]);
  const upToDate = new FakeResponse();
  h.attach(upToDate as never, 'dev_a', String(h.lastId));
  assert.equal(parseSse(upToDate.text).filter((e) => e.event).length, 0);
  h.close();
});

test('an id the ring no longer holds (or from another gateway run) gets reset', () => {
  const h = new SseHub({ startId: 100, ringSize: 2, pingMs: 60_000, focusOf: () => null });
  for (let i = 0; i < 5; i++) h.publish('status', { i });
  for (const last of ['100', '999999', 'abc']) {
    const res = new FakeResponse();
    h.attach(res as never, 'dev_a', last);
    const events = parseSse(res.text).filter((e) => e.event);
    assert.deepEqual(events.map((e) => e.event), ['reset'], last);
    assert.equal(Number(events[0]!.id), h.lastId);
  }
  h.close();
});

test('delta goes only to devices that have that conversation open, live and on resume', () => {
  const focus: Record<string, string | null> = { phone: 'T1', watch: null };
  const h = hub(focus);
  const phone = new FakeResponse();
  const watch = new FakeResponse();
  h.attach(phone as never, 'phone', undefined);
  h.attach(watch as never, 'watch', undefined);
  h.publish('delta', { text: 'x' }, { focus: 'T1' });
  h.publish('home', {});
  assert.deepEqual(parseSse(phone.text).filter((e) => e.event).map((e) => e.event), ['delta', 'home']);
  assert.deepEqual(parseSse(watch.text).filter((e) => e.event).map((e) => e.event), ['home']);
  h.closeDevice('phone');
  assert.equal(phone.ended, true);
  assert.equal(h.clientCount, 1);
  h.close();
});

class StalledResponse extends FakeResponse {
  destroyed = false;
  get writableLength() {
    return Buffer.byteLength(this.text);
  }
  destroy() {
    this.destroyed = true;
    this.emit('close');
  }
}

test('a stalled stream is dropped past its unsent-bytes limit and the phone resumes where it stopped', () => {
  const h = new SseHub({ startId: 100, pingMs: 60_000, maxPendingBytes: 200, focusOf: () => null });
  const stalled = new StalledResponse();
  h.attach(stalled as never, 'dev_a', undefined);
  const first = h.publish('status', { n: 1 });
  assert.equal(h.clientCount, 1);
  for (let n = 2; n <= 6; n += 1) h.publish('status', { n, pad: 'x'.repeat(40) });
  assert.equal(stalled.destroyed, true);
  assert.equal(h.clientCount, 0);
  const again = new FakeResponse();
  h.attach(again as never, 'dev_a', String(first));
  const resumed = parseSse(again.text).filter((e) => e.event === 'status');
  assert.deepEqual(resumed.map((e) => e.data.n), [2, 3, 4, 5, 6]);
  h.close();
});

test('onLastStreamClosed fires once only when a device has no remaining streams, not on overlap or closeDevice', () => {
  const closed: string[] = [];
  const h = new SseHub({
    startId: 100,
    pingMs: 60_000,
    maxPendingBytes: 200,
    focusOf: () => null,
    onLastStreamClosed: (deviceId) => closed.push(deviceId),
  });
  const s1 = new FakeResponse();
  const s2 = new FakeResponse();
  h.attach(s1 as never, 'phone', undefined);
  h.attach(s2 as never, 'phone', undefined);
  s1.emit('close');
  s1.emit('error');
  assert.deepEqual(closed, [], 's2 is still open');
  s2.emit('close');
  s2.emit('close');
  assert.deepEqual(closed, ['phone'], 'fired once when last stream closed');

  // Stalled drop with no other stream fires once; with an overlapping stream does not.
  const stalled1 = new StalledResponse();
  const healthy = new FakeResponse();
  h.attach(stalled1 as never, 'phone', undefined);
  h.attach(healthy as never, 'phone', undefined);
  for (let n = 0; n < 6; n += 1) h.publish('status', { n, pad: 'x'.repeat(40) });
  assert.equal(stalled1.destroyed, true);
  assert.deepEqual(closed, ['phone'], 'healthy overlapping stream keeps device alive');
  healthy.emit('close');
  assert.deepEqual(closed, ['phone', 'phone']);

  // closeDevice (used during device revocation) does not invoke onLastStreamClosed.
  const revoked = new FakeResponse();
  h.attach(revoked as never, 'revoked_dev', undefined);
  h.closeDevice('revoked_dev');
  assert.deepEqual(closed, ['phone', 'phone']);
  h.close();
});

test('pairing codes work once and expire after five minutes; only key hashes are stored', async () => {
  let now = 1_000_000;
  const storage = memoryStorage();
  const registry = new DeviceRegistry(storage, { now: () => now });
  const { code } = await registry.createPairCode();
  const paired = await registry.pair({ code, deviceName: '示例 iPhone', platform: 'ios' });
  assert.match(paired.deviceKey, /^mgk_[0-9a-f]{48}$/);
  assert.match(paired.device.deviceId, /^dev_[0-9a-f]{8}$/);
  await assert.rejects(registry.pair({ code, deviceName: 'again', platform: 'ios' }), /unknown, used or expired/);
  const stored = JSON.stringify(storage.entries.get(DEVICES_KEY)?.value);
  assert.ok(!stored.includes(paired.deviceKey));
  assert.ok(stored.includes(sha256(paired.deviceKey)));
  assert.ok(!JSON.stringify([...storage.entries.values()]).includes(code));

  const late = await registry.createPairCode();
  now += 5 * 60_000 + 1;
  await assert.rejects(registry.pair({ code: late.code, deviceName: 'late', platform: 'watchos' }), /expired/);
});

test('a device key authenticates until revoked; unknown keys never do', async () => {
  const storage = memoryStorage();
  const registry = new DeviceRegistry(storage);
  const { code } = await registry.createPairCode();
  const { device, deviceKey } = await registry.pair({ code, deviceName: 'phone', platform: 'ios' });
  assert.equal((await registry.authenticate(deviceKey))?.deviceId, device.deviceId);
  assert.equal(await registry.authenticate('mgk_' + '0'.repeat(48)), null);
  assert.equal(await registry.authenticate('not-a-key'), null);
  assert.deepEqual(await registry.revoke(device.deviceId), [device.deviceId]);
  assert.equal(await registry.authenticate(deviceKey), null);
  assert.deepEqual(await registry.list(), []);
});

test('the self-signed certificate parses, verifies, names the Mac and is pinned by its DER SHA-256', () => {
  const created = createSelfSignedCertificate({
    commonName: 'Mac Cat Café mobile gateway',
    dnsNames: ['mac.local'],
    ipAddresses: ['192.168.1.20'],
    notBefore: new Date('2026-11-29T00:00:00Z'),
    validDays: 825,
  });
  const x509 = new X509Certificate(created.certPem);
  assert.ok(x509.verify(x509.publicKey));
  assert.equal(x509.checkHost('mac.local'), 'mac.local');
  assert.equal(x509.checkIP('192.168.1.20'), '192.168.1.20');
  assert.equal(x509.ca, false);
  assert.equal(created.fingerprint, createHash('sha256').update(x509.raw).digest('hex'));
  assert.equal(x509.fingerprint256.replaceAll(':', '').toLowerCase(), created.fingerprint);
  assert.equal(new Date(x509.validTo).toISOString().slice(0, 10), '2029-03-03');
});

test('the certificate is created once per data directory, 0600 in a 0700 folder, and concurrent callers agree', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mg-cert-'));
  try {
    const names = { hostname: 'mac', ipAddresses: ['10.0.0.2'] };
    const [a, b] = await Promise.all([ensureCertificate(dir, names), ensureCertificate(dir, names)]);
    assert.equal(a.fingerprint, b.fingerprint);
    const again = await ensureCertificate(dir, names);
    assert.equal(again.fingerprint, a.fingerprint);
    assert.equal((await stat(join(dir, 'tls'))).mode & 0o777, 0o700);
    assert.deepEqual(await readdir(join(dir, 'tls')), ['gateway.pem']);
    assert.equal((await stat(join(dir, 'tls', 'gateway.pem'))).mode & 0o777, 0o600);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a key read that started before a revoke cannot put the revoked device back into the cache', async () => {
  const storage = memoryStorage();
  const registry = new DeviceRegistry(storage);
  const { code } = await registry.createPairCode();
  const { device, deviceKey } = await registry.pair({ code, deviceName: '示例 iPhone', platform: 'ios' });

  // The next storage read of the device list is held, returning the list as it was before the revoke.
  const before = await storage.get(DEVICES_KEY);
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const realGet = storage.get.bind(storage);
  let holdNext = true;
  storage.get = async (key: string) => {
    if (key === DEVICES_KEY && holdNext) {
      holdNext = false;
      await held;
      return structuredClone(before);
    }
    return realGet(key);
  };

  const inflight = registry.authenticate(deviceKey); // cache is empty after pair(): this read goes to storage
  // The settings page revokes through its own registry; this one only hears invalidate().
  assert.deepEqual(await new DeviceRegistry(storage).revoke(device.deviceId), [device.deviceId]);
  registry.invalidate();
  release();
  assert.equal(await inflight, null, 'a read that predates the revoke is read again, not answered from');
  assert.equal(await registry.authenticate(deviceKey), null, 'the stale read must not be cached');
  assert.equal(registry.isRevoked(device.deviceId), false); // generation alone did it

  registry.forget(device.deviceId);
  assert.equal(registry.isRevoked(device.deviceId), true);
});
