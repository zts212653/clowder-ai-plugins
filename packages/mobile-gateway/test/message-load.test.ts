// How much the gateway reads from the host for messages (owner instance, boot125: every reconnect re-read
// every watched thread at once, and every message event re-read the latest 30). Events that carry their
// messages are taken as they are; a bare append reads just those ids; catching up reads only what came
// after the newest known message, at most two threads at a time. All data is made up.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createMobileGatewayPlugin } from '../src/index.ts';
import { DeviceRegistry } from '../src/pairing/devices.ts';
import { GatewayStore } from '../src/state/store.ts';
import { ReconnectBackoff } from '../src/upstream/socket.ts';
import { startFakeUpstream } from './fake-upstream.ts';
import { memoryStorage, silentLog } from './helpers.ts';
import { call, events, until } from './https-client.ts';

const MIN = 60_000;
const P = 'thread_demo_parent';
let seq = 0;
function msg(threadId: string, kind: 'owner' | string, at: number, extra: Record<string, unknown> = {}) {
  const id = `${String(at).padStart(16, '0')}-${String(++seq).padStart(6, '0')}-0000demo`;
  return kind === 'owner'
    ? { id, timestamp: at, content: `示例：主人第 ${seq} 句`, type: 'user', from: { kind: 'user', userId: 'default-user' }, catId: null, threadId, ...extra }
    : { id, timestamp: at, content: `示例：猫第 ${seq} 句`, type: 'assistant', from: { kind: 'agent', catId: kind }, catId: kind, threadId, lifecycle: { status: 'completed' }, ...extra };
}

/** One conversation the owner talks in, with `kids` conversations opened from it: all of them watched. */
async function boot(kids: number) {
  const now = Date.now();
  const kidIds = Array.from({ length: kids }, (_, i) => `thread_demo_kid_${String(i).padStart(2, '0')}`);
  const threads = [
    { id: P, title: '示例：总线', lastActiveAt: now - MIN, participants: ['opus55'] },
    ...kidIds.map((id, i) => ({ id, title: `示例：子线 ${i}`, parentThreadId: P, lastActiveAt: now - 2 * MIN, participants: ['opus55'] })),
  ];
  const messages = new Map<string, any[]>([[P, [msg(P, 'owner', now - 10 * MIN), msg(P, 'opus55', now - 9 * MIN)]], ...kidIds.map((id) => [id, [msg(id, 'opus55', now - 8 * MIN)]] as [string, any[]])]);
  const upstream = await startFakeUpstream({ cats: [{ id: 'opus55', nickname: '宪宪' }], threads, messages, executions: [], groups: [], constellation: null, cancel: () => ({ status: 200, body: {} }) });
  const dataPath = await mkdtemp(join(tmpdir(), 'mg-load-'));
  const storage = memoryStorage();
  const host = { dataPath, storage, config: { get: async () => undefined }, log: silentLog };
  const definition = createMobileGatewayPlugin({ upstreamBase: upstream.url, webBase: upstream.url, bindHost: '127.0.0.1', listenPort: 0 }).create();
  const settings = definition.settings(host);
  const activation = await definition.start(host);
  const rows = (await settings.actions['mobile.devices']!({})) as any;
  const port = Number(/:(\d+)$|端口 (\d+)/.exec(rows.data.rows[0].detail)!.slice(1).find(Boolean));
  const { code } = await new DeviceRegistry(storage).createPairCode();
  const key = (await call(port, 'POST', '/v1/pair', { body: { code, deviceName: '示例 iPhone', platform: 'ios' } })).body.deviceKey as string;
  await call(port, 'GET', '/v1/home', { key }); // ready
  await until(async () => (await upstream.roomSize(`thread:${P}`)) > 0 && (kids === 0 || (await upstream.roomSize(`thread:${kidIds.at(-1)}`)) > 0));
  await new Promise((r) => setTimeout(r, 400)); // the first-connect catch-up is done
  return {
    upstream,
    port,
    key,
    kidIds,
    focus: (id: string | null) => call(port, 'POST', '/v1/focus', { key, body: { conversationId: id } }),
    reads: (threadId?: string) => upstream.messageReads.filter((r) => !threadId || r.threadId === threadId),
    async close() {
      await activation.stop();
      await upstream.close();
      await rm(dataPath, { recursive: true, force: true });
    },
  };
}

test('the after-cursor: the newest known message, or just before a reply still being written that lands earlier', () => {
  let now = 1_795_960_000_000;
  const store = new GatewayStore(() => now);
  assert.equal(store.afterCursor(P), null); // nothing known: the caller reads the latest page
  const a = msg(P, 'owner', now - 5000);
  const draft = { ...msg(P, 'opus55', now - 9000), lifecycle: { status: 'processing' } }; // started before a
  store.ingest(P, [a, draft]);
  assert.equal(store.afterCursor(P), String(now - 9000 - 1)); // the reply would land before a
  store.ingest(P, [{ ...draft, lifecycle: { status: 'completed' } }]);
  assert.equal(store.afterCursor(P), `${now - 5000}:${a.id}`);
  const stuck = { ...msg(P, 'opus55', now - 7000), lifecycle: { status: 'processing' } };
  store.ingest(P, [stuck]);
  now += 61 * MIN; // a draft pending for over an hour is let go
  assert.equal(store.afterCursor(P), `${now - 61 * MIN - 5000}:${a.id}`);
});

test('reconnect backoff: 1 s, 2 s, 5 s, 10 s, 30 s (±20%); only a connection that stayed up 60 s starts over', () => {
  let now = 0;
  let random = 0.5;
  const backoff = new ReconnectBackoff(() => now, () => random);
  const delays: number[] = [];
  for (let i = 0; i < 6; i++) {
    backoff.connected();
    now += 45_000; // each lives 45 s, then a ping timeout
    delays.push(backoff.next());
  }
  assert.deepEqual(delays, [1000, 2000, 5000, 10_000, 30_000, 30_000]);
  backoff.connected();
  now += 61_000;
  assert.equal(backoff.next(), 1000); // stayed up past 60 s: from the start again
  assert.equal(backoff.next(), 2000); // a failed try (no connection) keeps growing
  random = 0;
  assert.equal(backoff.next(), 4000); // 5 s − 20%
  random = 0.999_999;
  assert.equal(backoff.next(), 12_000); // 10 s + 20%
});

test('events that carry their messages are taken as they are, without reading', async (t) => {
  const g = await boot(0);
  t.after(g.close);
  await g.focus(P);
  const sse = events(g.port, g.key);
  await new Promise((r) => setTimeout(r, 50));
  const before = g.reads(P).length;
  const reply = msg(P, 'opus55', Date.now(), { content: '示例：生命周期带来的回话' });
  g.upstream.io.to(`thread:${P}`).emit('message_lifecycle_updated', { ...reply, threadId: P });
  await sse.waitFor((e) => e.event === 'message' && e.data.message.text === '示例：生命周期带来的回话');
  const draft = msg(P, 'opus55', Date.now(), { content: '示例：还在写', lifecycle: { status: 'processing' } });
  g.upstream.io.to(`thread:${P}`).emit('message_lifecycle_updated', { ...draft, threadId: P });
  const delivered = msg(P, 'owner', Date.now(), { content: '示例：送达带来的话' });
  g.upstream.io.to(`thread:${P}`).emit('messages_delivered', { threadId: P, messageIds: [delivered.id], deliveredAt: Date.now(), messages: [delivered] });
  await sse.waitFor((e) => e.event === 'message' && e.data.message.text === '示例：送达带来的话');
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(g.reads(P).length, before); // nothing was read
  assert.ok(!sse.list().some((e) => e.event === 'message' && e.data.message.text === '示例：还在写'));
  sse.close();
});

test('a burst of appends reads just those messages, in one read', async (t) => {
  const g = await boot(0);
  t.after(g.close);
  await g.focus(P);
  const sse = events(g.port, g.key);
  await new Promise((r) => setTimeout(r, 50));
  const before = g.reads(P).length;
  const burst = [0, 1, 2].map((i) => msg(P, 'opus55', Date.now() + i, { content: `示例：第 ${i} 条` }));
  g.upstream.state.messages.get(P)!.push(...burst);
  for (const m of burst) g.upstream.io.to(`thread:${P}`).emit('thread_message_appended', { threadId: P, messageId: m.id, catId: 'opus55' });
  await sse.waitFor((e) => e.event === 'message' && e.data.message.text === '示例：第 2 条');
  await new Promise((r) => setTimeout(r, 400));
  const reads = g.reads(P).slice(before);
  assert.deepEqual(reads.map((r) => [...(r.messageIds ?? ['(not by id)'])].sort()), [burst.map((m) => m.id).sort()]);
  sse.close();
});

test('a finished turn reads only what came after the newest known message', async (t) => {
  const g = await boot(0);
  t.after(g.close);
  await g.focus(P);
  const sse = events(g.port, g.key);
  await new Promise((r) => setTimeout(r, 50));
  const newest = g.upstream.state.messages.get(P)!.at(-1);
  const before = g.reads(P).length;
  g.upstream.state.messages.get(P)!.push(msg(P, 'opus55', Date.now(), { content: '示例：说完了' }));
  g.upstream.io.to(`thread:${P}`).emit('agent_message', { type: 'done', catId: 'opus55', threadId: P, isFinal: true });
  await sse.waitFor((e) => e.event === 'message' && e.data.message.text === '示例：说完了');
  assert.deepEqual(g.reads(P).slice(before).map((r) => r.after), [`${newest.timestamp}:${newest.id}`]);
  sse.close();
});

test('a reconnect catches up 50 watched threads with after-reads, at most two at a time', async (t) => {
  const g = await boot(49);
  t.after(g.close);
  g.upstream.state.messagesDelayMs = 30;
  g.upstream.resetMessagesInFlightMax();
  const before = g.upstream.messageReads.length;
  g.upstream.restart(); // the socket drops (ping timeout); the gateway reconnects and catches up
  const watched = [P, ...g.kidIds];
  await until(() => new Set(g.upstream.messageReads.slice(before).map((r) => r.threadId)).size >= watched.length, 15_000);
  await new Promise((r) => setTimeout(r, 500));
  const reads = g.upstream.messageReads.slice(before);
  t.diagnostic(`reconnect, 50 watched threads: ${reads.length} message reads (${reads.filter((r) => r.after).length} after-reads, ${reads.filter((r) => !r.after && !r.messageIds).length} latest-page reads of limit ${reads[0]?.limit}), at most ${g.upstream.messagesInFlightMax()} in flight`);
  assert.equal(reads.length, watched.length);
  assert.ok(reads.every((r) => r.after), 'every read is an after-read');
  assert.deepEqual(new Set(reads.map((r) => r.threadId)), new Set(watched));
  assert.ok(g.upstream.messagesInFlightMax() <= 2, `at most 2 in flight, saw ${g.upstream.messagesInFlightMax()}`);
});
