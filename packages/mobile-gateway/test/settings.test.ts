import assert from 'node:assert/strict';
import test from 'node:test';
import { deviceRows, pairUrl } from '../src/settings.ts';

test('the pairing QR carries exactly the protocol v1 fields', () => {
  const url = pairUrl({ hostname: 'Demo-Mac', ip: '192.168.1.20', port: 48124, fingerprint: 'ab'.repeat(32), code: 'Zx9-_q' });
  const parsed = new URL(url);
  assert.equal(parsed.protocol, 'catcafe:');
  assert.equal(parsed.host, 'pair');
  assert.deepEqual(Object.fromEntries(parsed.searchParams), {
    v: '1',
    h: 'Demo-Mac.local',
    ip: '192.168.1.20',
    p: '48124',
    fp: 'ab'.repeat(32),
    c: 'Zx9-_q',
  });
});

test('device rows: a gateway status row, then one row per device with a confirmed revoke action', () => {
  const now = Date.UTC(2026, 10, 29, 14, 30);
  const result = deviceRows(
    [{ deviceId: 'dev_7f3a9c2e', name: '示例 iPhone', platform: 'ios', keyHash: 'h', pairedAt: now, lastSeenAt: now }],
    { state: 'running', port: 48124, message: null, fingerprint: 'f', publicHost: null },
    null,
    now,
  );
  assert.equal(result.rows.length, 2);
  assert.equal(result.rows[0]!.key, 'gateway');
  const device = result.rows[1]!;
  assert.equal(device.key, 'dev_7f3a9c2e');
  assert.match(device.detail, /^iPhone · 上次来过 /);
  assert.deepEqual(device.actions?.map((a) => [a.action, a.input]), [['revoke', { deviceId: 'dev_7f3a9c2e' }]]);
  assert.ok(device.actions![0]!.confirm.length <= 200);
  assert.equal(result.pollUntil, now + 5 * 60_000);
  const refused = deviceRows([], null, '端口 3002 留给猫咖自己', now);
  assert.deepEqual(refused.rows.map((r) => r.label), ['网关没启动']);
});
