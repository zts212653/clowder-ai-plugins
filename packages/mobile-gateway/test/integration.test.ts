import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createMobileGatewayPlugin } from '../src/index.ts';
import { DeviceRegistry } from '../src/pairing/devices.ts';
import { ensureCertificate } from '../src/tls/cert-store.ts';
import { assertSameShape, fixture, fixtureText, HOME_STAR_OPTIONAL_FIELDS, memoryStorage, parseSse, silentLog } from './helpers.ts';
import { call, events, until } from './https-client.ts';
import { boot, CHILD, DAY, HOME_OPTIONAL, LEARN, MAIN, MIN, msg, now, OLD_LEAD, OPTIONAL, PLAIN, QUIET, state, TEAM_A, TEAM_B } from './integration-world.ts';

// Everything here is made up: the repository is public.
const sample = (event: string) => parseSse(fixtureText('events.sse')).find((e) => e.event === event)!.data;

test('gateway end to end against a fake Cat Café', async (t) => {
  const g = await boot(state());
  t.after(g.close);
  const { port, upstream, settings } = g;
  assert.equal(g.rows.data.rows[0].label, '网关在运行');
  const fingerprint = (await ensureCertificate(g.dataPath, { hostname: 'x', ipAddresses: [] })).fingerprint;
  let key = '';
  let deviceId = '';

  await t.test('pairing: QR in settings, one-time code, pinned certificate, device key', async () => {
    const qr = (await settings.actions['mobile.pair']!({})) as any;
    if (qr.render === 'img') {
      assert.match(qr.data.url, /^data:image\/png;base64,/);
      assert.match(qr.label, /5 分钟/);
    } else assert.deepEqual([qr.render, /局域网地址/.test(qr.data)], ['text', true]); // machines without a LAN address
    const { code } = await new DeviceRegistry(g.storage).createPairCode();
    const bad = await call(port, 'POST', '/v1/pair', { body: { code: 'nope', deviceName: 'x', platform: 'ios' } });
    assert.deepEqual([bad.status, bad.body.code], [401, 'code_invalid']);
    const ok = await call(port, 'POST', '/v1/pair', { body: { code, deviceName: '示例 iPhone', platform: 'ios' } });
    assert.equal(ok.status, 200);
    assert.equal(ok.fingerprint, fingerprint);
    assertSameShape(ok.body, fixture('pair.response.json'));
    const reused = await call(port, 'POST', '/v1/pair', { body: { code, deviceName: 'again', platform: 'ios' } });
    assert.equal(reused.status, 401);
    key = ok.body.deviceKey;
    deviceId = ok.body.deviceId;
  });
  assert.ok(key);

  await t.test('every endpoint but pair needs a known device key', async () => {
    for (const path of ['/v1/home', '/v1/events', `/v1/conversations/${MAIN}`, '/v1/avatars/opus55']) {
      const res = await call(port, 'GET', path, { key: 'mgk_' + 'f'.repeat(48) });
      assert.deepEqual([res.status, res.body.code], [401, 'device_unknown'], path);
    }
  });

  await t.test('home lists the host stars and waiting items and keeps the corner list, in the fixture shape', async () => {
    const res = await call(port, 'GET', '/v1/home', { key });
    assert.equal(res.status, 200);
    const home = res.body;
    const expected = fixture('home.json');
    const strip = (h: any) => ({ ...h, talking: [], stars: [], waiting: [], stale: [], quiet: [] });
    assertSameShape(strip(home), strip(expected), '$', OPTIONAL);
    const convSlot = expected.talking.find((s: any) => s.kind === 'conversation');
    const groupSlot = expected.talking.find((s: any) => s.kind === 'group');
    for (const slot of home.talking) assertSameShape(slot, slot.kind === 'group' ? groupSlot : convSlot, '$.talking', OPTIONAL);
    // Every why kind against the fixture's example of that kind; kids against the fixture's kid.
    const whyByKind = new Map<string, any>(expected.stars.flatMap((s: any) => s.why).map((w: any) => [w.kind, w]));
    const kid = expected.stars.flatMap((s: any) => s.kids)[0];
    const starOptional = new Set([...HOME_OPTIONAL, ...HOME_STAR_OPTIONAL_FIELDS]);
    for (const star of home.stars) {
      assertSameShape({ ...star, why: [], kids: [] }, { ...expected.stars[0], why: [], kids: [] }, '$.stars', starOptional);
      for (const w of star.why) assertSameShape(w, whyByKind.get(w.kind), `$.stars.why.${w.kind}`);
      for (const k of star.kids) assertSameShape(k, kid, '$.stars.kids');
    }
    for (const w of home.waiting) assertSameShape(w, expected.waiting[0], '$.waiting', HOME_OPTIONAL);
    assert.deepEqual(home.stale.map((w: any) => [w.id, w.conversationName, w.staleSince]), [['wait_demo_old', '没人说话的线', now - 2 * DAY]]);
    for (const w of home.stale) assertSameShape(w, expected.stale[0], '$.stale', HOME_OPTIONAL);
    for (const w of home.quiet) assertSameShape(w, expected.quiet[0], '$.quiet', HOME_OPTIONAL);
    assert.deepEqual(home.stars.map((c: any) => [c.id, c.name, c.presentation, c.homePinned, c.folded]), [
      [MAIN, '家里的大事', 'lead', true, false],
      [LEARN, '示例模型优化', 'lead', false, false],
      [OLD_LEAD, '前端性能', 'lead', true, false], // past the first 12 but pinned
      [QUIET, '没人说话的线', 'plain', false, true],
    ]);
    assert.deepEqual([home.starsAsOf, home.allCount], [now - MIN, 8]);
    assert.deepEqual(home.composeTarget, { conversationId: MAIN, name: '家里的大事' });
    const main = home.stars[0];
    assert.deepEqual(main.homeFields, { ...expected.stars[0].homeFields, lastOtherAt: now - MIN });
    assert.deepEqual([main.cat.name, main.cat.model, main.cat.avatarUrl, main.running, main.status.kind], ['宪宪', 'Opus 5.5', '/v1/avatars/opus55', 1, 'replied']);
    assert.deepEqual(main.kids, [{ id: CHILD, title: '示例：手机 App 第一版', lastActiveAt: now - 2 * MIN, running: true, waiting: true }]);
    // The corner list is the quiet view as before, every conversation saying how it presents and whether it is pinned.
    assert.deepEqual(home.talking.map((s: any) => [s.id, s.presentation ?? s.latest.presentation, s.homePinned ?? s.latest.homePinned]), [
      [MAIN, 'lead', true],
      [PLAIN, 'plain', false],
      [LEARN, 'lead', false],
      ['group:demo_inference', 'plain', false],
      [OLD_LEAD, 'lead', true], // pinned, so it keeps a corner-list slot although the owner has been quiet there
    ]);
    const group = home.talking[3];
    assert.deepEqual([group.name, group.conversationCount, group.latest.id, group.latest.cat.name], ['示例推理优化', 2, TEAM_A, '小太阳']);
    assert.deepEqual(home.working.map((w: any) => [w.id, w.parentId]), [[CHILD, MAIN]]);
    assert.deepEqual(home.waiting.map((w: any) => [w.id, w.kind, w.conversationId, w.conversationName, w.cat?.name]), [
      ['wait_demo_child', 'mention', CHILD, '示例：手机 App 第一版', '宪宪'],
      ['wait_demo_learn', 'approval', LEARN, '示例模型优化', '奶盖'],
    ]);
    assert.deepEqual([home.stars[1].needsYou, home.talking[2].needsYou], [1, 1]);
    assert.deepEqual(upstream.conciergeWrites, []);
  });

  await t.test('conversations, earlier parts, cards, older messages, children and groups read in the fixture shapes', async () => {
    const res = await call(port, 'GET', `/v1/conversations/${MAIN}`, { key });
    assert.equal(res.status, 200);
    const expected = fixture('conversation.json');
    assertSameShape({ ...res.body, messages: [] }, { ...expected, messages: [] }, '$', OPTIONAL);
    for (const m of res.body.messages)
      assertSameShape(m, expected.messages.find((e: any) => e.author.kind === m.author.kind), '$.messages', OPTIONAL);
    assert.equal(res.body.conversation.presentation, 'lead');
    assert.deepEqual(res.body.children, { total: 1, running: 1 });
    const last = res.body.messages.at(-1);
    assert.deepEqual([last.text, last.earlier], ['示例：看完了，都接上了。', [{ text: '示例：我先去看一眼。' }]]);
    assert.deepEqual([last.bubbles, last.process], [['示例：看完了，都接上了。'], { toolCalls: 1, durationMs: 2000, brief: ['示例：我先去看一眼。'] }]);
    assert.deepEqual([res.body.processView, res.body.draft], ['brief', { text: '', revision: 0 }]);
    assert.ok(!JSON.stringify(res.body).includes('参数不该到手机'));
    assert.deepEqual(last.blocks, [{ kind: 'card', title: '示例进展', body: '- A 队在跑。', tone: 'info', fields: [{ label: '现在', value: '18.8 ms' }], links: [{ label: 'A 队', conversationId: TEAM_A }] }]);
    assert.ok(res.body.messages.slice(0, -1).every((m: any) => m.earlier.length === 0));
    const older = await call(port, 'GET', `/v1/conversations/${MAIN}/messages?before=${encodeURIComponent(res.body.messages[1].id)}&limit=5`, { key });
    assert.deepEqual(older.body, { messages: [res.body.messages[0]], hasMore: false });
    const plain = await call(port, 'GET', `/v1/conversations/${PLAIN}`, { key });
    assert.equal(plain.body.conversation.presentation, 'plain');
    const children = await call(port, 'GET', `/v1/conversations/${MAIN}/children`, { key });
    assert.deepEqual([children.body.conversationId, children.body.total, children.body.running], [MAIN, 1, 1]);
    assert.deepEqual(children.body.conversations.map((c: any) => [c.id, c.presentation, c.status.kind, c.status.executionId, c.status.invocationId]), [
      [CHILD, 'plain', 'thinking', 'exec_demo_child', 'inv_demo_child'],
    ]);
    const group = await call(port, 'GET', '/v1/groups/group%3Ademo_inference', { key });
    assertSameShape(group.body, fixture('group.json'), '$', OPTIONAL);
    assert.deepEqual(group.body.conversations.map((c: any) => c.id), [TEAM_A, TEAM_B]);
    const all = await call(port, 'GET', '/v1/conversations?scope=all', { key });
    assert.deepEqual(all.body.conversations.map((c: any) => c.id), [MAIN, CHILD, LEARN, TEAM_A, TEAM_B, PLAIN, OLD_LEAD, QUIET]);
    assert.ok(all.body.conversations.every((c: any) => c.presentation === (c.id === MAIN || c.id === LEARN || c.id === OLD_LEAD ? 'lead' : 'plain')));
    assert.deepEqual(all.body.conversations.filter((c: any) => c.homePinned).map((c: any) => c.id), [MAIN, OLD_LEAD]);
    assert.equal(all.body.conversations.find((c: any) => c.id === CHILD).needsYou, 1);
    const missing = await call(port, 'GET', '/v1/conversations/thread_demo_missing', { key });
    assert.deepEqual([missing.status, missing.body.code], [404, 'conversation_not_found']);
  });

  await t.test('live: home rows always get messages, others only when open; delta then the final message', async () => {
    await until(async () => (await upstream.roomSize(`thread:${LEARN}`)) > 0 && (await upstream.roomSize(`thread:${PLAIN}`)) > 0);
    const sse = events(port, key);
    await new Promise((r) => setTimeout(r, 50));
    // Nobody has PLAIN open: its new reply is not pushed as a message.
    upstream.state.messages.get(PLAIN)!.push(msg(PLAIN, 'opus55', Date.now(), { content: '示例：后台的回话' }));
    upstream.io.to(`thread:${PLAIN}`).emit('agent_message', { type: 'done', catId: 'opus55', threadId: PLAIN, isFinal: true });
    // A home row (a star not folded) always is, even when nobody has it open.
    upstream.state.messages.get(LEARN)!.push(msg(LEARN, 'gemini-neon', Date.now(), { content: '示例：学习线的新消息', extra: { rich: { v: 1, blocks: [{ kind: 'checklist', title: '示例清单', items: [{ id: 'a', text: 'x' }] }] } } }));
    upstream.io.to(`thread:${LEARN}`).emit('agent_message', { type: 'done', catId: 'gemini-neon', threadId: LEARN, isFinal: true });
    const leadMessage = await sse.waitFor((e) => e.event === 'message' && e.data.conversationId === LEARN);
    assert.equal(leadMessage.data.message.text, '示例：学习线的新消息');
    assert.deepEqual(leadMessage.data.message.blocks, [{ kind: 'unsupported', title: '示例清单' }]);
    assertSameShape({ ...leadMessage.data, message: { ...leadMessage.data.message, blocks: [] } }, sample('message'), '$', OPTIONAL);
    await new Promise((r) => setTimeout(r, 400));
    assert.ok(!sse.list().some((e) => e.event === 'message' && e.data.conversationId === PLAIN));

    await call(port, 'POST', '/v1/focus', { key, body: { conversationId: PLAIN } });
    await new Promise((r) => setTimeout(r, 50));
    const room = upstream.io.to(`thread:${PLAIN}`);
    room.emit('agent_message', { type: 'status', catId: 'opus55', threadId: PLAIN, content: '在读示例稿', invocationId: 'exec_demo_plain', turnInvocationId: 'inv_demo_plain' });
    const status = await sse.waitFor((e) => e.event === 'status' && e.data.conversationId === PLAIN && e.data.status.kind === 'working');
    assert.deepEqual(status.data.status, {
      kind: 'working',
      text: '在读示例稿',
      at: status.data.status.at,
      executionId: 'exec_demo_plain',
      invocationId: 'inv_demo_plain',
      cat: { id: 'opus55', name: '宪宪', model: 'Opus 5.5', avatarUrl: '/v1/avatars/opus55' },
    });
    assertSameShape(status.data, sample('status'));
    room.emit('agent_message', { type: 'text', catId: 'opus55', threadId: PLAIN, content: '好，', invocationId: 'exec_demo_plain', turnInvocationId: 'inv_demo_plain' });
    room.emit('agent_message', { type: 'text', catId: 'opus55', threadId: PLAIN, content: '马上。', invocationId: 'exec_demo_plain', turnInvocationId: 'inv_demo_plain' });
    const delta = await sse.waitFor((e) => e.event === 'delta' && e.data.text === '马上。');
    assertSameShape(delta.data, sample('delta'));
    upstream.state.messages.get(PLAIN)!.push(msg(PLAIN, 'opus55', Date.now(), { content: '好，马上。' }));
    room.emit('agent_message', { type: 'done', catId: 'opus55', threadId: PLAIN, isFinal: true, invocationId: 'exec_demo_plain' });
    const final = await sse.waitFor((e) => e.event === 'message' && e.data.message.text === '好，马上。');
    assert.equal(final.data.replacesStreamId, delta.data.streamId);
    // Open on the phone is not read: only the phone says what it showed (POST …/read, test/read-position.test.ts).
    assert.equal(upstream.readAcks.length, 0, JSON.stringify(upstream.readAcks));
    assert.deepEqual(final.data.message.earlier, []);
    const replied = await sse.waitFor((e) => e.event === 'status' && e.data.conversationId === PLAIN && e.data.status.kind === 'replied');
    assert.deepEqual([Object.keys(replied.data.status).sort(), replied.data.status.key], [['at', 'key', 'kind', 'text'], 'replied']);
    assert.ok(!Object.hasOwn(status.data.status, 'key')); // 在读示例稿 is the cat's own progress line
    const ids = sse.list().map((e) => Number(e.id));
    assert.deepEqual([...ids].sort((a, b) => a - b), ids);

    // Resume after the status event: everything later is replayed, nothing earlier.
    const resumed = events(port, key, status.id);
    await resumed.waitFor((e) => e.event === 'message');
    assert.ok(resumed.list().every((e) => Number(e.id) > Number(status.id)));
    resumed.close();
    sse.close();
    await call(port, 'POST', '/v1/focus', { key, body: { conversationId: null } });
  });

  await t.test('send: an uppercase clientId round-trips as one lowercase id (202, echo, history) and dedupes', async () => {
    const sse = events(port, key);
    const clientId = '6F1C2B9E-2D4A-4C1B-9E0A-1B2C3D4E5F60'; // what the iOS app sends (UUID().uuidString)
    const lower = clientId.toLowerCase();
    const body = { clientId, text: '示例：B 队那边怎么样' };
    const first = await call(port, 'POST', `/v1/conversations/${TEAM_B}/messages`, { key, body });
    const second = await call(port, 'POST', `/v1/conversations/${TEAM_B}/messages`, { key, body });
    const sameIdOtherCase = await call(port, 'POST', `/v1/conversations/${TEAM_B}/messages`, { key, body: { ...body, clientId: lower } });
    assert.equal(first.status, 202);
    assert.equal(first.body.clientId, lower);
    assert.deepEqual(second.body, first.body);
    assert.deepEqual(sameIdOtherCase.body, first.body);
    assert.equal(upstream.posts.length, 1);
    assert.equal(upstream.posts[0].body.idempotencyKey, lower);
    assert.ok(upstream.posts[0].csrf);
    const echo = await sse.waitFor((e) => e.event === 'message' && e.data.message.id === first.body.messageId);
    assert.equal(echo.data.message.clientId, lower);
    assert.deepEqual([echo.data.message.author, echo.data.message.blocks, echo.data.message.earlier], [{ kind: 'user' }, [], []]);
    const history = await call(port, 'GET', `/v1/conversations/${TEAM_B}`, { key });
    assert.equal(history.body.messages.find((m: any) => m.id === first.body.messageId)?.clientId, lower);
    const home = await sse.waitFor((e) => e.event === 'home' && e.data.talking.some((s: any) => s.kind === 'group' && s.latest.id === TEAM_B));
    assert.equal(home.data.composeTarget.conversationId, MAIN); // the home composer follows the host's stars only
    const conflict = await call(port, 'POST', `/v1/conversations/${MAIN}/messages`, { key, body: { clientId, text: 'x' } });
    assert.equal(conflict.status, 409);
    const invalid = await call(port, 'POST', `/v1/conversations/${MAIN}/messages`, { key, body: { clientId: 'not-a-uuid', text: 'x' } });
    assert.equal(invalid.status, 400);
    sse.close();
  });

  await t.test('stop maps the upstream 409s and sends the exact invocation', async () => {
    const body = { executionId: 'exec_demo_child', invocationId: 'inv_demo_child' };
    upstream.state.cancel = () => ({ status: 409, body: { code: 'EXECUTION_REPLACED' } });
    const replaced = await call(port, 'POST', `/v1/conversations/${CHILD}/stop`, { key, body });
    assert.deepEqual([replaced.status, replaced.body.code], [409, 'execution_replaced']);
    upstream.state.cancel = () => ({ status: 409, body: { code: 'EXECUTION_NOT_ACTIVE' } });
    const inactive = await call(port, 'POST', `/v1/conversations/${CHILD}/stop`, { key, body });
    assert.deepEqual([inactive.status, inactive.body.code], [409, 'execution_not_active']);
    upstream.state.cancel = () => ({ status: 200, body: { ok: true, cancelled: true } });
    const ok = await call(port, 'POST', `/v1/conversations/${CHILD}/stop`, { key, body });
    assert.deepEqual([ok.status, ok.body], [200, {}]);
    assert.deepEqual(upstream.cancels.at(-1).body, { catId: 'opus55', expectedInvocationId: 'inv_demo_child' });
    const unknown = await call(port, 'POST', `/v1/conversations/${CHILD}/stop`, { key, body: { executionId: 'exec_demo_gone', invocationId: 'inv_demo_x' } });
    assert.deepEqual([unknown.status, unknown.body.code], [409, 'execution_not_active']);
    const half = await call(port, 'POST', `/v1/conversations/${CHILD}/stop`, { key, body: { executionId: 'exec_demo_child' } });
    assert.deepEqual([half.status, half.body.code], [400, 'bad_request']);
  });

  await t.test('avatars are proxied from the local web assets', async () => {
    const res = await call(port, 'GET', '/v1/avatars/opus55', { key });
    assert.deepEqual([res.status, res.headers['content-type']], [200, 'image/png']);
    const none = await call(port, 'GET', '/v1/avatars/codex61-sol', { key });
    assert.equal(none.status, 404);
  });

  await t.test('an API restart re-sessions, rejoins the home-row rooms and tells phones to reset', async () => {
    const sse = events(port, key);
    await new Promise((r) => setTimeout(r, 50));
    upstream.restart();
    await sse.waitFor((e) => e.event === 'reset', 10_000);
    await until(async () => (await upstream.roomSize(`thread:${OLD_LEAD}`)) > 0, 10_000);
    assert.equal((await call(port, 'GET', '/v1/home', { key })).status, 200);
    sse.close();
  });

  await t.test('revoking a device in settings closes its stream, releases the room it had open, and its key stops working', async () => {
    const sse = events(port, key);
    await call(port, 'POST', '/v1/focus', { key, body: { conversationId: QUIET } });
    await until(async () => (await upstream.roomSize(`thread:${QUIET}`)) > 0);
    const result = (await settings.actions['mobile.revoke']!({ input: { deviceId } })) as any;
    assert.equal(result.render, 'rows');
    assert.equal(result.data.rows.length, 1); // only the gateway row is left
    await until(() => sse.closed);
    await until(async () => (await upstream.roomSize(`thread:${QUIET}`)) === 0, 3000);
    const res = await call(port, 'GET', '/v1/home', { key });
    assert.deepEqual([res.status, res.body.code], [401, 'device_unknown']);
    assert.deepEqual(upstream.conciergeWrites, []);
  });
});

test('the plugin entry never throws out of start and refuses the Cat Café ports', async () => {
  const dataPath = await mkdtemp(join(tmpdir(), 'mg-port-'));
  try {
    const storage = memoryStorage();
    const host = { dataPath, storage, config: { get: async (k: string) => (k === 'port' ? 3002 : undefined) }, log: silentLog };
    const definition = createMobileGatewayPlugin({ upstreamBase: 'http://127.0.0.1:9' }).create();
    const activation = await definition.start(host);
    const rows = (await definition.settings(host).actions['mobile.devices']!({})) as any;
    assert.equal(rows.data.rows[0].label, '网关没启动');
    assert.match(rows.data.rows[0].detail, /3002/);
    const pair = (await definition.settings(host).actions['mobile.pair']!({})) as any;
    assert.equal(pair.render, 'text');
    assert.match(pair.data, /3002/);
    await activation.stop();
  } finally {
    await rm(dataPath, { recursive: true, force: true });
  }
});
