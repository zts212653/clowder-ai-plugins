// The Mac sleeping is not the host going quiet. Owner's instance 12-17: lid closed, three dark wakes, each a
// "ping timeout" in the same second and then a reconnect that read about 200 threads again. Node's timers count
// the sleep, so the heartbeat timer armed before it fires on waking. The host runs in the gateway's own process
// there, as the fake does here: freezing the event loop stops both sides the way the Mac sleeping does.
// The heartbeat is cut to 250 ms + 250 ms so a 4 s freeze is many cycles. All data is made up.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createMobileGatewayPlugin } from '../src/index.ts';
import { DeviceRegistry } from '../src/pairing/devices.ts';
import { FreezeWatch } from '../src/upstream/freeze.ts';
import { startFakeUpstream } from './fake-upstream.ts';
import { memoryStorage } from './helpers.ts';
import { call, until } from './https-client.ts';

const MIN = 60_000;
const P = 'thread_demo_parent';
const FREEZE_MS = 4000;
const GRACE = 'mobile gateway: upstream ping overdue just after a freeze; waiting one more cycle';

/** Nothing in this process runs for `ms`: not the gateway, not the host. */
function freeze(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One conversation and `kids` opened from it, all watched; started and caught up. */
async function boot(kids: number) {
  const now = Date.now();
  const kidIds = Array.from({ length: kids }, (_, i) => `thread_demo_kid_${String(i).padStart(2, '0')}`);
  const threads = [
    { id: P, title: '示例：总线', lastActiveAt: now - MIN, participants: ['opus55'] },
    ...kidIds.map((id, i) => ({ id, title: `示例：子线 ${i}`, parentThreadId: P, lastActiveAt: now - 2 * MIN, participants: ['opus55'] })),
  ];
  const line = (threadId: string, at: number, owner = false) => ({
    id: `${String(at).padStart(16, '0')}-00000${owner ? 1 : 2}-0000demo`,
    timestamp: at,
    threadId,
    ...(owner
      ? { content: '示例：主人说一句', type: 'user', from: { kind: 'user', userId: 'default-user' }, catId: null }
      : { content: '示例：猫说一句', type: 'assistant', from: { kind: 'agent', catId: 'opus55' }, catId: 'opus55', lifecycle: { status: 'completed' } }),
  });
  const messages = new Map<string, any[]>([[P, [line(P, now - 10 * MIN, true), line(P, now - 9 * MIN)]], ...kidIds.map((id) => [id, [line(id, now - 8 * MIN)]] as [string, any[]])]);
  const upstream = await startFakeUpstream({ cats: [{ id: 'opus55', nickname: '宪宪' }], threads, messages, executions: [], groups: [], constellation: null, cancel: () => ({ status: 200, body: {} }), pingIntervalMs: 250, pingTimeoutMs: 250 });
  const dataPath = await mkdtemp(join(tmpdir(), 'mg-freeze-'));
  const storage = memoryStorage();
  const logs: Array<{ level: string; message: string; fields?: Record<string, unknown> }> = [];
  const host = { dataPath, storage, config: { get: async () => undefined }, log: (level: string, message: string, fields?: Record<string, unknown>) => void logs.push({ level, message, fields }) };
  const definition = createMobileGatewayPlugin({ upstreamBase: upstream.url, webBase: upstream.url, bindHost: '127.0.0.1', listenPort: 0 }).create();
  const settings = definition.settings(host);
  const activation = await definition.start(host);
  const rows = (await settings.actions['mobile.devices']!({})) as any;
  const port = Number(/:(\d+)$|端口 (\d+)/.exec(rows.data.rows[0].detail)!.slice(1).find(Boolean));
  const { code } = await new DeviceRegistry(storage).createPairCode();
  const key = (await call(port, 'POST', '/v1/pair', { body: { code, deviceName: '示例 iPhone', platform: 'ios' } })).body.deviceKey as string;
  await call(port, 'GET', '/v1/home', { key }); // ready
  const watched = [P, ...kidIds];
  await until(async () => (await upstream.roomSize(`thread:${P}`)) > 0 && (await upstream.roomSize(`thread:${kidIds.at(-1)}`)) > 0);
  await until(() => watched.every((id) => upstream.messageReads.filter((r) => r.threadId === id).length >= 2), 20_000); // the first-connect catch-up
  await sleep(300);
  return {
    upstream,
    watched,
    logs,
    graces: () => logs.filter((l) => l.message === GRACE),
    async close() {
      await activation.stop();
      await upstream.close();
      await rm(dataPath, { recursive: true, force: true });
    },
  };
}

test('the Mac sleeping keeps the upstream connection: no reconnect, no catch-up, events still arrive', async (t) => {
  const g = await boot(49);
  t.after(g.close);
  const connections = g.upstream.connections();
  const before = g.upstream.messageReads.length;
  freeze(FREEZE_MS);
  await sleep(3000); // six heartbeats
  const reads = g.upstream.messageReads.slice(before);
  t.diagnostic(`frozen ${FREEZE_MS} ms with 50 threads watched: ${g.upstream.connections() - connections} reconnects, ${reads.length} message reads`);
  assert.equal(g.upstream.connections(), connections, 'no reconnect');
  assert.equal(reads.length, 0, 'no catch-up');
  assert.equal(g.graces().length, 1, 'the timeout on waking waited one more cycle');
  assert.ok(!g.logs.some((l) => l.message === 'mobile gateway: upstream socket closed'));
  assert.ok(Number(g.graces()[0]!.fields!.frozenMs) >= FREEZE_MS - 100);
  assert.ok((await g.upstream.roomSize(`thread:${P}`)) > 0, 'still in the rooms');
  // Still listening: a finished turn in a watched thread reads it.
  g.upstream.io.to(`thread:${P}`).emit('agent_message', { type: 'done', catId: 'opus55', threadId: P, isFinal: true });
  await until(() => g.upstream.messageReads.length > before, 5000);
  assert.deepEqual(g.upstream.messageReads.slice(before).map((r) => r.threadId), [P]);
});

test('a host gone quiet is still let go one cycle after a freeze, and that reconnect catches up as before', async (t) => {
  const g = await boot(9);
  t.after(g.close);
  const connections = g.upstream.connections();
  const before = g.upstream.messageReads.length;
  await g.upstream.silenceHeartbeats();
  freeze(FREEZE_MS);
  await until(() => g.upstream.connections() > connections, 5000);
  await until(() => new Set(g.upstream.messageReads.slice(before).map((r) => r.threadId)).size >= g.watched.length, 10_000);
  assert.equal(g.graces().length, 1, 'one cycle of grace, then let go');
  assert.ok(g.logs.some((l) => l.message === 'mobile gateway: upstream socket closed' && l.fields?.reason === 'ping timeout'));
  assert.deepEqual(new Set(g.upstream.messageReads.slice(before).map((r) => r.threadId)), new Set(g.watched));
});

// Known boundary, kept as it was before: the host has sent a ping and waits for the pong when the process freezes.
// Its own pong wait (pingTimeout) runs out across the freeze and it closes the socket before reading the pong.
// The window is the pong's round trip inside one process, about a loop turn in every 25 s heartbeat; none of the
// three dark wakes measured on the owner's instance hit it (all were the gateway's own timeout). The close is
// logged with `frozenMs` so a lid-closed measurement can count it; seen at all, a reconnect after a freeze
// should read fewer threads (Task 0634, the classified catch-up).
test('a freeze while the host waits for the pong: the host closes first; reconnect and catch-up as before, logged as after a freeze', async (t) => {
  const g = await boot(9);
  t.after(g.close);
  const connections = g.upstream.connections();
  const before = g.upstream.messageReads.length;
  const [engine] = Object.values((g.upstream.io.engine as any).clients) as any[];
  const armPongWait = engine.resetPingTimeout.bind(engine);
  let frozen = false;
  engine.resetPingTimeout = () => {
    armPongWait();
    if (frozen) return;
    frozen = true;
    freeze(FREEZE_MS); // right after the host sent a ping and armed its wait for the pong
  };
  await until(() => g.upstream.connections() > connections, 10_000);
  await until(() => new Set(g.upstream.messageReads.slice(before).map((r) => r.threadId)).size >= g.watched.length, 15_000);
  const closed = g.logs.filter((l) => l.message === 'mobile gateway: upstream socket closed');
  assert.equal(closed.length, 1);
  assert.equal(closed[0]!.fields!.reason, 'transport close');
  assert.ok(Number(closed[0]!.fields!.frozenMs) >= FREEZE_MS - 100, 'the close says it came right after a freeze');
  assert.equal(g.graces().length, 0, 'the gateway did not time out; the host did');
});

test('without a freeze a host gone quiet times out as before, with no grace', async (t) => {
  const g = await boot(4);
  t.after(g.close);
  const connections = g.upstream.connections();
  await g.upstream.silenceHeartbeats();
  await until(() => g.upstream.connections() > connections, 5000);
  assert.equal(g.graces().length, 0);
  assert.ok(g.logs.some((l) => l.message === 'mobile gateway: upstream socket closed' && l.fields?.reason === 'ping timeout'));
});

test('freeze watch: a late tick is a freeze, noticed before and just after the next tick, then forgotten', () => {
  let now = 0;
  const watch = new FreezeWatch(() => now, 1000, 3000);
  for (let i = 0; i < 5; i++) {
    now += 1000;
    watch.tick();
    assert.equal(watch.frozenJustNow(), null, 'ticking on time');
  }
  now += 2500; // a slow loop, not a freeze
  assert.equal(watch.frozenJustNow(), null);
  watch.tick();
  now += 10_000; // the Mac slept; the timeout fires before the tick
  assert.equal(watch.frozenJustNow(), 10_000);
  watch.tick(); // or the tick ran first
  now += 5;
  assert.equal(watch.frozenJustNow(), 10_000);
  now += 1000;
  watch.tick();
  now += 1000;
  watch.tick();
  now += 1500; // more than 3 s after waking: a timeout now is a real one
  assert.equal(watch.frozenJustNow(), null);
});
