// The owner's read position (construction plan item 15): only the phone says what it showed him
// (`POST /v1/conversations/:id/read`); the gateway moves the host's position there, never further on its own,
// keeps the furthest of overlapping asks, and reads home again so unread and order follow the host promptly.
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

test('overlapping asks: the furthest asked for wins; a late ask for an older message never displaces it', async (t) => {
  const ids = ['0000000000000001-000001-00000001', '0000000000000002-000001-00000002', '0000000000000003-000001-00000003'];
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  t.after(() => release());
  const acks: string[] = [];
  const upstream = {
    json: async (method: string, _url: string, body: any) => {
      if (method !== 'PATCH') return null;
      acks.push(body.upToMessageId);
      if (acks.length === 1) await gate;
      return { advanced: true };
    },
  };
  const sync = new Sync({ upstream: upstream as any, store: new GatewayStore(() => Date.now()), hub: { publish() {} } as any, labels: { stop() {} } as any, focused: () => new Set(), setRooms() {}, log() {} });
  t.after(() => sync.stop());
  sync.markRead('thread_demo', ids[0]!);
  sync.markRead('thread_demo', ids[2]!); // the newest, shown while the first request is held
  sync.markRead('thread_demo', ids[1]!); // an older one, asked late
  release();
  await until(() => acks.length === 2);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(acks, [ids[0], ids[2]]);
});

test('over HTTP: while a read request is held, a newer then an older ask: the host gets the newer; a bad id is refused', async (t) => {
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
  assert.deepEqual(g.upstream.readAcks.map((x: any) => x.body.upToMessageId), [a.id, c.id]);
  assert.equal((await read('')).status, 400);
  assert.equal((await read('x'.repeat(101))).status, 400);
  assert.equal((await call(g.port, 'POST', '/v1/conversations/thread_demo_nowhere/read', { key: g.key, body: { upTo: a.id } })).status, 404);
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
