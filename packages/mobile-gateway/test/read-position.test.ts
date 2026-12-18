// The owner's read position (construction plan item 15): only the phone says which messages it showed him at a
// conversation's end (`POST /v1/conversations/:id/read`); the gateway sends each to the host as it is (the host
// orders them and never moves back), never a message the phone did not show, asks again with the same one when the
// host is busy, and reads home again so unread and order follow the host promptly, also when he speaks from
// another device.
// Also: a conversation pinned since the host last ranked home is a home row at once. All data is made up.
import assert from 'node:assert/strict';
import test from 'node:test';
import { DeviceRegistry } from '../src/pairing/devices.ts';
import { GatewayStore } from '../src/state/store.ts';
import { Sync } from '../src/state/sync.ts';
import { UpstreamError } from '../src/upstream/http.ts';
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

test('a phone whose event stream closed in the background: focus is released and what arrives is not read', async (t) => {
  const world = state();
  const star = world.constellation.stars.find((s: any) => s.threadId === LEARN);
  Object.assign(star, { onHome: true, homeOrder: 1, unread: false });
  const g = await paired(world);
  t.after(g.close);
  await call(g.port, 'GET', '/v1/home', { key: g.key });
  await call(g.port, 'POST', '/v1/focus', { key: g.key, body: { conversationId: LEARN } });
  await until(async () => (await g.upstream.roomSize(`thread:${LEARN}`)) > 0);
  const stream = events(g.port, g.key);
  await new Promise((r) => setTimeout(r, 120));
  stream.close(); // the app went to the background or disconnected: its event stream closed, releasing focus
  const unseen = msg(LEARN, 'opus55', Date.now(), { content: '示例：手机在后台时到达' });
  g.upstream.state.messages.get(LEARN)!.push(unseen);
  g.upstream.io.to(`thread:${LEARN}`).emit('thread_message_appended', { threadId: LEARN, messageId: unseen.id });
  await until(() => g.upstream.messageReads.some((r: any) => r.messageIds?.includes(unseen.id)));
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(g.upstream.readAcks.length, 0);
});

test('each shown id goes to the host as it is; one asked for while on its way is sent once more after', async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  t.after(() => release());
  const asks: Array<{ method: string; url: string; body: any }> = [];
  const upstream = {
    json: async (method: string, url: string, body: any) => {
      if (method !== 'PATCH') return null;
      asks.push({ method, url, body });
      if (asks.length === 1) await gate;
      return { advanced: true, caughtUp: true };
    },
  };
  const sync = new Sync({ upstream: upstream as any, store: new GatewayStore(() => Date.now()), hub: { publish() {} } as any, labels: { stop() {} } as any, focused: () => new Set(), setRooms() {}, log() {} });
  t.after(() => sync.stop());
  sync.markRead('thread_demo', ['msg_a']);
  sync.markRead('thread_demo', ['msg_b', 'msg_c']);
  sync.markRead('thread_demo', ['msg_a', 'msg_b']); // a new visit says msg_a again while it is on its way
  release();
  await until(() => asks.length === 3);
  await new Promise((r) => setTimeout(r, 50));
  // The host orders them; the gateway sends what the phone showed, once each it took.
  assert.deepEqual(asks.map((a) => [a.url, a.body.upToMessageId]), [
    ['/api/threads/thread_demo/read', 'msg_a'],
    ['/api/threads/thread_demo/read', 'msg_b'],
    ['/api/threads/thread_demo/read', 'msg_c'],
  ]);
  sync.markRead('thread_demo', ['msg_c']);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(asks.length, 3, 'an id the host took is not sent again');
});

test('a message the host has and the phone did not show is never read: on the way, or after it arrives', async (t) => {
  const g = await paired();
  t.after(g.close);
  const now = Date.now();
  const [a, b] = [msg(PLAIN, 'opus55', now + 1000), msg(PLAIN, 'gemini-neon', now + 2000)];
  g.upstream.state.messages.get(PLAIN)!.push(a);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  t.after(() => release());
  g.upstream.state.holdReadAck = (index) => (index === 0 ? gate : undefined);
  const read = (seen: unknown) => call(g.port, 'POST', `/v1/conversations/${PLAIN}/read`, { key: g.key, body: { seen } });
  assert.equal((await read([a.id])).status, 202);
  await until(() => g.upstream.readAcks.length === 1);
  g.upstream.state.messages.get(PLAIN)!.push(b); // reaches the host after the phone showed a, before the host answers
  release();
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(g.upstream.readAcks.map((x: any) => [x.upToMessageId, Boolean(x.csrf)]), [[a.id, true]]);
});

test('the host is busy: it is asked again with the same message, not a newer one', async (t) => {
  const g = await paired();
  t.after(g.close);
  const shown = g.upstream.state.messages.get(PLAIN)!.at(-1)!;
  g.upstream.state.readAckStatus = (index) => (index === 0 ? 503 : undefined);
  assert.equal((await call(g.port, 'POST', `/v1/conversations/${PLAIN}/read`, { key: g.key, body: { seen: [shown.id] } })).status, 202);
  await until(() => g.upstream.readAcks.length === 1);
  const newer = msg(PLAIN, 'gemini-neon', Date.now() + 5000, { content: '示例：手机还没拿到的新消息' });
  g.upstream.state.messages.get(PLAIN)!.push(newer);
  await until(() => g.upstream.readAcks.length === 2, 5000);
  assert.deepEqual(g.upstream.readAcks.map((x: any) => x.upToMessageId), [shown.id, shown.id]);
});

test('a message the host could not take yet is sent when the phone says it again; bad bodies are 400, an unknown conversation 404', async (t) => {
  const g = await paired();
  t.after(g.close);
  const shown = g.upstream.state.messages.get(PLAIN)!.at(-1)!;
  g.upstream.state.readAckAnswer = (index) => (index === 0 ? { advanced: false, caughtUp: false, handledMention: false } : undefined);
  const read = (body: unknown, id = PLAIN) => call(g.port, 'POST', `/v1/conversations/${id}/read`, { key: g.key, body });
  assert.equal((await read({ seen: [shown.id] })).status, 202);
  await until(() => g.upstream.readAcks.length === 1);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await read({ seen: [shown.id] })).status, 202);
  await until(() => g.upstream.readAcks.length === 2);
  assert.equal((await read({ seen: [shown.id] })).status, 202); // taken now: not sent again
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(g.upstream.readAcks.length, 2);
  for (const bad of [{}, { seen: [] }, { seen: [''] }, { seen: ['x'.repeat(101)] }, { seen: [7] }, { seen: 'msg' }, { seen: Array.from({ length: 51 }, (_, i) => `m${i}`) }]) {
    assert.equal((await read(bad)).status, 400, JSON.stringify(bad).slice(0, 60));
  }
  assert.equal((await read({ seen: [shown.id] }, 'thread_demo_nowhere')).status, 404);
});

test('shown while still queued: the host takes nothing yet, the gateway asks it again later without the phone', async (t) => {
  const g = await paired();
  t.after(g.close);
  const shown = g.upstream.state.messages.get(PLAIN)!.at(-1)!;
  g.upstream.state.readAckAnswer = (index) => (index === 0 ? { advanced: false, caughtUp: false, handledMention: false } : undefined);
  assert.equal((await call(g.port, 'POST', `/v1/conversations/${PLAIN}/read`, { key: g.key, body: { seen: [shown.id] } })).status, 202);
  await until(() => g.upstream.readAcks.length === 2, 8000);
  assert.deepEqual(g.upstream.readAcks.map((x: any) => x.upToMessageId), [shown.id, shown.id]);
});

test('a message the host cannot take yet has one chain of later asks, however often the phone says it; taken or refused ends it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const asks: string[] = [];
  const answers: Record<string, 'not-yet' | 'take' | 'gone'> = { msg_a: 'not-yet', msg_b: 'not-yet', msg_c: 'not-yet' };
  const upstream = {
    json: async (method: string, _url: string, body: any) => {
      if (method !== 'PATCH') return null;
      asks.push(body.upToMessageId);
      const answer = answers[body.upToMessageId];
      if (answer === 'gone') throw new UpstreamError(400, null, 'not in this thread');
      return answer === 'take' ? { advanced: true, caughtUp: true } : { advanced: false, caughtUp: false };
    },
  };
  const sync = new Sync({ upstream: upstream as any, store: new GatewayStore(() => Date.now()), hub: { publish() {} } as any, labels: { stop() {} } as any, focused: () => new Set(), setRooms() {}, log() {} });
  t.after(() => sync.stop());
  const settle = async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  };
  const asked = (id: string) => asks.filter((x) => x === id).length;
  const later = async (ms: number) => {
    t.mock.timers.tick(ms);
    await settle();
  };
  sync.markRead('thread_demo', ['msg_a']);
  await settle();
  sync.markRead('thread_demo', ['msg_a']); // left the end and came back: a new visit asks at once
  await settle();
  assert.equal(asked('msg_a'), 2);
  for (const ms of [5000, 15000, 45000, 120000, 300000]) await later(ms);
  assert.equal(asked('msg_a'), 7, 'two visits, then one chain of five later asks');
  await later(3_600_000);
  assert.equal(asked('msg_a'), 7, 'and none after the last');

  sync.markRead('thread_demo', ['msg_b']);
  await settle();
  answers.msg_b = 'take';
  await later(5000);
  assert.equal(asked('msg_b'), 2, 'asked again once, and taken');
  await later(3_600_000);
  assert.equal(asked('msg_b'), 2, 'taken ends the chain');

  sync.markRead('thread_demo', ['msg_c']);
  await settle();
  answers.msg_c = 'gone';
  await later(5000);
  assert.equal(asked('msg_c'), 2);
  await later(3_600_000);
  assert.equal(asked('msg_c'), 2, 'refused ends the chain');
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
  assert.equal((await call(g.port, 'POST', `/v1/conversations/${LEARN}/read`, { key: g.key, body: { seen: [newest.id] } })).status, 202);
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

test('phone clears focus in background: new messages count unread in all list, and caughtUp read clears it', async (t) => {
  const g = await paired();
  t.after(g.close);
  await call(g.port, 'GET', '/v1/home', { key: g.key });
  const allUnread = async () =>
    ((await call(g.port, 'GET', '/v1/conversations?scope=all', { key: g.key })).body.conversations as any[]).find((c) => c.id === PLAIN)?.unread as number;

  // Phone opens PLAIN in foreground: arriving reply does not bump local unread.
  assert.equal((await call(g.port, 'POST', '/v1/focus', { key: g.key, body: { conversationId: PLAIN } })).status, 200);
  await until(async () => (await g.upstream.roomSize(`thread:${PLAIN}`)) > 0);
  const inFront = msg(PLAIN, 'opus55', Date.now(), { content: '示例：前台打开时到达' });
  g.upstream.state.messages.get(PLAIN)!.push(inFront);
  g.upstream.io.to(`thread:${PLAIN}`).emit('thread_message_appended', { threadId: PLAIN, messageId: inFront.id });
  await until(() => g.upstream.messageReads.some((r: any) => r.messageIds?.includes(inFront.id)));
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(await allUnread(), 0);

  // Phone enters background and clears focus; watch keeps room subscribed so new message is received.
  const watch = await call(g.port, 'POST', '/v1/devices/watch', { key: g.key, body: { deviceName: '示例 Apple Watch' } });
  assert.equal(watch.status, 200);
  assert.equal((await call(g.port, 'POST', '/v1/focus', { key: g.key, body: { conversationId: null } })).status, 200);
  // Make sure PLAIN is still watched as a home row or active thread so message arrives while phone focus is null.
  const star = g.upstream.state.constellation.stars.find((s: any) => s.threadId === LEARN);
  Object.assign(star, { onHome: true, homeOrder: 1 });
  await until(async () => (await g.upstream.roomSize(`thread:${LEARN}`)) > 0);
  const allUnreadLearn = async () =>
    ((await call(g.port, 'GET', '/v1/conversations?scope=all', { key: g.key })).body.conversations as any[]).find((c) => c.id === LEARN)?.unread as number;
  assert.equal(await allUnreadLearn(), 0);

  const bgMsg = msg(LEARN, 'opus55', Date.now() + 1000, { content: '示例：切后台后到达' });
  g.upstream.state.messages.get(LEARN)!.push(bgMsg);
  g.upstream.io.to(`thread:${LEARN}`).emit('thread_message_appended', { threadId: LEARN, messageId: bgMsg.id });
  await until(async () => (await allUnreadLearn()) === 1, 3000);

  // Phone returns to foreground and reports the message read (host answers caughtUp: true): all-list unread clears.
  assert.equal((await call(g.port, 'POST', `/v1/conversations/${LEARN}/read`, { key: g.key, body: { seen: [bgMsg.id] } })).status, 202);
  await until(async () => (await allUnreadLearn()) === 0, 3000);
});

test('phoneFocused reflects only iPhone foreground focus on conversation detail and message events', async (t) => {
  const g = await paired();
  t.after(g.close);
  await call(g.port, 'GET', '/v1/home', { key: g.key });
  const watchRes = await call(g.port, 'POST', '/v1/devices/watch', { key: g.key, body: { deviceName: '示例 Apple Watch' } });
  assert.equal(watchRes.status, 200);
  const watchKey: string = watchRes.body.deviceKey;

  // Only the watch has PLAIN open (phone is not viewing it): phoneFocused must be false.
  assert.equal((await call(g.port, 'POST', '/v1/focus', { key: watchKey, body: { conversationId: PLAIN } })).status, 200);
  await until(async () => (await g.upstream.roomSize(`thread:${PLAIN}`)) > 0);
  const watchStream = events(g.port, watchKey);
  t.after(() => watchStream.close());
  await new Promise((r) => setTimeout(r, 100));

  const detailWatchOnly = await call(g.port, 'GET', `/v1/conversations/${PLAIN}`, { key: watchKey });
  assert.equal(detailWatchOnly.status, 200);
  assert.equal(detailWatchOnly.body.phoneFocused, false);

  const first = msg(PLAIN, 'opus55', Date.now(), { content: '示例：只有手表开着时的回复' });
  g.upstream.state.messages.get(PLAIN)!.push(first);
  g.upstream.io.to(`thread:${PLAIN}`).emit('thread_message_appended', { threadId: PLAIN, messageId: first.id });
  const firstEvent = await watchStream.waitFor((e) => e.event === 'message' && e.data?.message?.id === first.id, 3000);
  assert.equal(firstEvent.data.phoneFocused, false);

  // Phone opens PLAIN in foreground: both detail and live message event report phoneFocused: true.
  assert.equal((await call(g.port, 'POST', '/v1/focus', { key: g.key, body: { conversationId: PLAIN } })).status, 200);
  const detailPhoneOpen = await call(g.port, 'GET', `/v1/conversations/${PLAIN}`, { key: watchKey });
  assert.equal(detailPhoneOpen.body.phoneFocused, true);

  const second = msg(PLAIN, 'opus55', Date.now() + 1000, { content: '示例：手机正开着时的回复' });
  g.upstream.state.messages.get(PLAIN)!.push(second);
  g.upstream.io.to(`thread:${PLAIN}`).emit('thread_message_appended', { threadId: PLAIN, messageId: second.id });
  const secondEvent = await watchStream.waitFor((e) => e.event === 'message' && e.data?.message?.id === second.id, 3000);
  assert.equal(secondEvent.data.phoneFocused, true);

  // Phone goes to background (clears focus): phoneFocused flips back to false even while watch still has PLAIN open.
  assert.equal((await call(g.port, 'POST', '/v1/focus', { key: g.key, body: { conversationId: null } })).status, 200);
  const detailPhoneBg = await call(g.port, 'GET', `/v1/conversations/${PLAIN}`, { key: watchKey });
  assert.equal(detailPhoneBg.body.phoneFocused, false);

  const third = msg(PLAIN, 'opus55', Date.now() + 2000, { content: '示例：手机进后台后的回复' });
  g.upstream.state.messages.get(PLAIN)!.push(third);
  g.upstream.io.to(`thread:${PLAIN}`).emit('thread_message_appended', { threadId: PLAIN, messageId: third.id });
  const thirdEvent = await watchStream.waitFor((e) => e.event === 'message' && e.data?.message?.id === third.id, 3000);
  assert.equal(thirdEvent.data.phoneFocused, false);
});

test('stale read ack for A does not wipe unread count of newer message B; partial reads deduct only covered messages', async (t) => {
  const world = state();
  const star = world.constellation.stars.find((s: any) => s.threadId === LEARN);
  Object.assign(star, { onHome: true, homeOrder: 1, unread: false });
  const g = await paired(world);
  t.after(g.close);
  await call(g.port, 'GET', '/v1/home', { key: g.key });
  await until(async () => (await g.upstream.roomSize(`thread:${LEARN}`)) > 0);
  const allUnread = async () =>
    ((await call(g.port, 'GET', '/v1/conversations?scope=all', { key: g.key })).body.conversations as any[]).find((c) => c.id === LEARN)?.unread as number;

  // Phone opens LEARN in foreground and receives A (read ack for A is held in flight).
  assert.equal((await call(g.port, 'POST', '/v1/focus', { key: g.key, body: { conversationId: LEARN } })).status, 200);
  const now = Date.now();
  const msgA = msg(LEARN, 'opus55', now, { content: '示例：正在看时到达的 A' });
  g.upstream.state.messages.get(LEARN)!.push(msgA);
  g.upstream.io.to(`thread:${LEARN}`).emit('thread_message_appended', { threadId: LEARN, messageId: msgA.id });
  await until(() => g.upstream.messageReads.some((r: any) => r.messageIds?.includes(msgA.id)));
  assert.equal(await allUnread(), 0);

  let releaseA!: () => void;
  const gateA = new Promise<void>((r) => (releaseA = r));
  t.after(() => releaseA());
  g.upstream.state.holdReadAck = (index) => (index === 0 ? gateA : undefined);
  assert.equal((await call(g.port, 'POST', `/v1/conversations/${LEARN}/read`, { key: g.key, body: { seen: [msgA.id] } })).status, 202);
  await until(() => g.upstream.readAcks.length === 1);

  // Phone leaves LEARN; B arrives while unfocused -> all-list unread becomes 1.
  assert.equal((await call(g.port, 'POST', '/v1/focus', { key: g.key, body: { conversationId: null } })).status, 200);
  const msgB = msg(LEARN, 'opus55', now + 1000, { content: '示例：退出后到达的 B' });
  g.upstream.state.messages.get(LEARN)!.push(msgB);
  g.upstream.io.to(`thread:${LEARN}`).emit('thread_message_appended', { threadId: LEARN, messageId: msgB.id });
  await until(async () => (await allUnread()) === 1, 3000);

  // Releasing A's ack (caughtUp: true for A) must NOT wipe B's unread count.
  releaseA();
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(await allUnread(), 1, 'stale caughtUp ack for A must keep B unread');
  assert.deepEqual(g.upstream.readAcks.map((x: any) => x.upToMessageId), [msgA.id]);

  // Another unfocused message C arrives -> unread becomes 2; confirming B drops it to 1, confirming C clears to 0.
  const msgC = msg(LEARN, 'opus55', now + 2000, { content: '示例：继续未读的 C' });
  g.upstream.state.messages.get(LEARN)!.push(msgC);
  g.upstream.io.to(`thread:${LEARN}`).emit('thread_message_appended', { threadId: LEARN, messageId: msgC.id });
  await until(async () => (await allUnread()) === 2, 3000);

  assert.equal((await call(g.port, 'POST', `/v1/conversations/${LEARN}/read`, { key: g.key, body: { seen: [msgB.id] } })).status, 202);
  await until(() => g.upstream.readAcks.length === 2);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(await allUnread(), 1, 'confirming B must leave C unread');

  assert.equal((await call(g.port, 'POST', `/v1/conversations/${LEARN}/read`, { key: g.key, body: { seen: [msgC.id] } })).status, 202);
  await until(async () => (await allUnread()) === 0, 3000);
});

test('phone disconnecting offline reclaims phoneFocused while overlapping reconnect streams preserve it', async (t) => {
  const g = await paired();
  t.after(g.close);
  await call(g.port, 'GET', '/v1/home', { key: g.key });
  const watchRes = await call(g.port, 'POST', '/v1/devices/watch', { key: g.key, body: { deviceName: '示例 Apple Watch' } });
  assert.equal(watchRes.status, 200);
  const watchKey: string = watchRes.body.deviceKey;

  // Watch and phone both open PLAIN; phone connects SSE stream S1.
  assert.equal((await call(g.port, 'POST', '/v1/focus', { key: watchKey, body: { conversationId: PLAIN } })).status, 200);
  assert.equal((await call(g.port, 'POST', '/v1/focus', { key: g.key, body: { conversationId: PLAIN } })).status, 200);
  await until(async () => (await g.upstream.roomSize(`thread:${PLAIN}`)) > 0);
  const watchStream = events(g.port, watchKey);
  const phoneStream1 = events(g.port, g.key);
  t.after(() => {
    watchStream.close();
    phoneStream1.close();
  });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal((await call(g.port, 'GET', `/v1/conversations/${PLAIN}`, { key: watchKey })).body.phoneFocused, true);

  // Overlapping reconnect: S2 attaches before S1 closes -> closing S1 must keep phoneFocused true.
  const phoneStream2 = events(g.port, g.key);
  t.after(() => phoneStream2.close());
  await new Promise((r) => setTimeout(r, 120));
  phoneStream1.close();
  await new Promise((r) => setTimeout(r, 150));
  assert.equal((await call(g.port, 'GET', `/v1/conversations/${PLAIN}`, { key: watchKey })).body.phoneFocused, true);
  const duringOverlap = msg(PLAIN, 'opus55', Date.now(), { content: '示例：重连交叠时的回复' });
  g.upstream.state.messages.get(PLAIN)!.push(duringOverlap);
  g.upstream.io.to(`thread:${PLAIN}`).emit('thread_message_appended', { threadId: PLAIN, messageId: duringOverlap.id });
  const overlapEvent = await watchStream.waitFor((e) => e.event === 'message' && e.data?.message?.id === duringOverlap.id, 3000);
  assert.equal(overlapEvent.data.phoneFocused, true);

  // Phone now disconnects completely without sending POST /v1/focus {conversationId: null}.
  phoneStream2.close();
  await until(async () => (await call(g.port, 'GET', `/v1/conversations/${PLAIN}`, { key: watchKey })).body.phoneFocused === false, 3000);
  const afterDrop = msg(PLAIN, 'opus55', Date.now() + 1000, { content: '示例：手机断线后的回复' });
  g.upstream.state.messages.get(PLAIN)!.push(afterDrop);
  g.upstream.io.to(`thread:${PLAIN}`).emit('thread_message_appended', { threadId: PLAIN, messageId: afterDrop.id });
  const dropEvent = await watchStream.waitFor((e) => e.event === 'message' && e.data?.message?.id === afterDrop.id, 3000);
  assert.equal(dropEvent.data.phoneFocused, false);
});
