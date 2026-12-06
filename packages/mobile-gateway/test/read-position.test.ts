// The owner's read position (construction plan item 15): only the phone says when it showed him a conversation's
// end (`POST /v1/conversations/:id/read`); the gateway then has the host move his position to its latest delivered
// message (as the desktop does), asks again when the host is busy, and reads home again so unread and order follow
// the host promptly, also when he speaks from another device.
// Also: a conversation pinned since the host last ranked home is a home row at once. All data is made up.
import assert from 'node:assert/strict';
import test from 'node:test';
import { DeviceRegistry } from '../src/pairing/devices.ts';
import { GatewayStore } from '../src/state/store.ts';
import { Sync } from '../src/state/sync.ts';
import { boot, LEARN, msg, PLAIN, QUIET, state } from './integration-world.ts';
import { call, events, until } from './https-client.ts';

async function paired(world = state()) {
  const g = await boot(world);
  const { code } = await new DeviceRegistry(g.storage).createPairCode();
  const pair = await call(g.port, 'POST', '/v1/pair', { body: { code, deviceName: '示例 iPhone', platform: 'ios' } });
  assert.equal(pair.status, 200);
  return { ...g, key: pair.body.deviceKey as string };
}

const unreadOf = async (g: { port: number; key: string }, id: string) =>
  (await call(g.port, 'GET', '/v1/home', { key: g.key })).body.stars.find((s: any) => s.id === id).unread as number;

test('a phone in the background, its conversation still focused: what arrives is not read', async (t) => {
  const g = await paired();
  t.after(g.close);
  await call(g.port, 'GET', '/v1/home', { key: g.key });
  await call(g.port, 'POST', '/v1/focus', { key: g.key, body: { conversationId: PLAIN } });
  await until(async () => (await g.upstream.roomSize(`thread:${PLAIN}`)) > 0);
  const stream = events(g.port, g.key);
  await new Promise((r) => setTimeout(r, 120));
  stream.close(); // the app went to the background: its event stream closed, its focus stays
  const unseen = msg(PLAIN, 'opus55', Date.now(), { content: '示例：手机在后台时到达' });
  g.upstream.state.messages.get(PLAIN)!.push(unseen);
  g.upstream.io.to(`thread:${PLAIN}`).emit('thread_message_appended', { threadId: PLAIN, messageId: unseen.id });
  await until(() => g.upstream.messageReads.some((r: any) => r.messageIds?.includes(unseen.id)));
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(g.upstream.readAcks.length, 0);
});

test('asks while a read request is on its way: one more follows, not one per ask', async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  t.after(() => release());
  const asks: string[] = [];
  const upstream = {
    json: async (method: string, url: string) => {
      if (method !== 'POST') return null;
      asks.push(url);
      if (asks.length === 1) await gate;
      return { advanced: true, caughtUp: true };
    },
  };
  const sync = new Sync({ upstream: upstream as any, store: new GatewayStore(() => Date.now()), hub: { publish() {} } as any, labels: { stop() {} } as any, focused: () => new Set(), setRooms() {}, log() {} });
  t.after(() => sync.stop());
  sync.markRead('thread_demo');
  sync.markRead('thread_demo');
  sync.markRead('thread_demo');
  release();
  await until(() => asks.length === 2);
  await new Promise((r) => setTimeout(r, 50));
  // The host picks the latest delivered message in its own order; the gateway does not compare messages.
  assert.deepEqual(asks, ['/api/threads/thread_demo/read/latest', '/api/threads/thread_demo/read/latest']);
});

test('over HTTP: asks while one is held become one more; a bad id is refused, an unknown conversation is 404', async (t) => {
  const g = await paired();
  t.after(g.close);
  const now = Date.now();
  const [a, b, c] = [msg(PLAIN, 'opus55', now + 1000), msg(PLAIN, 'opus55', now + 2000), msg(PLAIN, 'opus55', now + 3000)];
  g.upstream.state.messages.get(PLAIN)!.push(a, b, c);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  t.after(() => release());
  g.upstream.state.holdReadAck = (index) => (index === 0 ? gate : undefined);
  const read = (upTo: unknown) => call(g.port, 'POST', `/v1/conversations/${PLAIN}/read`, { key: g.key, body: { upTo } });
  assert.equal((await read(a.id)).status, 202);
  await until(() => g.upstream.readAcks.length === 1);
  assert.equal((await read(c.id)).status, 202);
  assert.equal((await read(b.id)).status, 202);
  release();
  await until(() => g.upstream.readAcks.length === 2);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(g.upstream.readAcks.map((x: any) => x.threadId), [PLAIN, PLAIN]);
  assert.equal((await read('')).status, 400);
  assert.equal((await read('x'.repeat(101))).status, 400);
  assert.equal((await call(g.port, 'POST', '/v1/conversations/thread_demo_nowhere/read', { key: g.key, body: { upTo: a.id } })).status, 404);
});

test('the host is busy when the phone reads: the gateway asks it again', async (t) => {
  const g = await paired();
  t.after(g.close);
  const newest = g.upstream.state.messages.get(PLAIN)!.at(-1)!;
  g.upstream.state.readAckStatus = (index) => (index === 0 ? 503 : undefined);
  assert.equal((await call(g.port, 'POST', `/v1/conversations/${PLAIN}/read`, { key: g.key, body: { upTo: newest.id } })).status, 202);
  await until(() => g.upstream.readAcks.length === 2, 5000);
  t.diagnostic(`asked again after the host answered 503`);
});

test('the owner speaks on a home star from another device: its unread follows the host without waiting for the minute poll', async (t) => {
  const world = state();
  const star = world.constellation.stars.find((s: any) => s.threadId === LEARN);
  Object.assign(star, { onHome: true, homeOrder: 1, unread: true });
  const g = await paired(world);
  t.after(g.close);
  assert.ok((await unreadOf(g, LEARN)) > 0);
  await until(async () => (await g.upstream.roomSize(`thread:${LEARN}`)) > 0);
  const own = msg(LEARN, 'owner', Date.now(), { content: '示例：在电脑上回的话' });
  g.upstream.state.messages.get(LEARN)!.push(own);
  star.unread = false; // answering from the desktop read it there
  g.upstream.io.to(`thread:${LEARN}`).emit('thread_message_appended', { threadId: LEARN, messageId: own.id });
  await until(async () => (await unreadOf(g, LEARN)) === 0, 3000);
});

test('someone else speaks on a home star: its unread follows the host without waiting for the minute poll', async (t) => {
  const world = state();
  const star = world.constellation.stars.find((s: any) => s.threadId === LEARN);
  Object.assign(star, { onHome: true, homeOrder: 1, unread: false });
  const g = await paired(world);
  t.after(g.close);
  assert.equal(await unreadOf(g, LEARN), 0);
  await until(async () => (await g.upstream.roomSize(`thread:${LEARN}`)) > 0);
  const newer = msg(LEARN, 'gemini-neon', Date.now(), { content: '示例：新回复' });
  g.upstream.state.messages.get(LEARN)!.push(newer);
  star.unread = true; // the host's read projection has moved
  g.upstream.io.to(`thread:${LEARN}`).emit('thread_message_appended', { threadId: LEARN, messageId: newer.id });
  const asked = Date.now();
  await until(async () => (await unreadOf(g, LEARN)) > 0, 3000);
  t.diagnostic(`unread shown ${Date.now() - asked} ms after the message event`);
});

test('the phone reads a conversation: home stops showing it unread without waiting for the minute poll', async (t) => {
  const world = state();
  const star = world.constellation.stars.find((s: any) => s.threadId === LEARN);
  Object.assign(star, { onHome: true, homeOrder: 1, unread: true });
  const g = await paired(world);
  t.after(g.close);
  assert.ok((await unreadOf(g, LEARN)) > 0);
  const newest = g.upstream.state.messages.get(LEARN)!.at(-1)!;
  g.upstream.state.holdReadAck = () => {
    star.unread = false; // the host applies the read before it answers
    return undefined;
  };
  assert.equal((await call(g.port, 'POST', `/v1/conversations/${LEARN}/read`, { key: g.key, body: { upTo: newest.id } })).status, 202);
  await until(async () => (await unreadOf(g, LEARN)) === 0, 3000);
});

test('pinned since the host last ranked home: a home row at once, after the ranked ones', async (t) => {
  const world = state();
  const quiet = world.constellation.stars.find((s: any) => s.threadId === QUIET);
  quiet.onHome = false; // the host's ranking predates the pin
  world.constellation.stars.forEach((s: any, i: number) => (s.homeOrder = s.onHome === false ? null : i + 1));
  const g = await paired(world);
  t.after(g.close);
  const before = await call(g.port, 'GET', '/v1/home', { key: g.key });
  assert.equal(before.body.stars.find((s: any) => s.id === QUIET).folded, true);
  const pin = await call(g.port, 'PUT', `/v1/conversations/${QUIET}/home`, { key: g.key, body: { onHome: true } });
  assert.equal(pin.status, 200, JSON.stringify(pin.body));
  const stars = (await call(g.port, 'GET', '/v1/home', { key: g.key })).body.stars as any[];
  const pinned = stars.find((s) => s.id === QUIET);
  assert.deepEqual([pinned.homePinned, pinned.folded], [true, false]);
  const rows = stars.filter((s) => !s.folded).map((s) => s.id);
  assert.equal(rows.at(-1), QUIET, `ranked rows keep their order, the unranked pin follows them: ${rows.join(', ')}`);
});
