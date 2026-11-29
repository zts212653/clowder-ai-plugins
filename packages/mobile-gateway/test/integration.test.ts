import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createMobileGatewayPlugin } from '../src/index.ts';
import { DeviceRegistry } from '../src/pairing/devices.ts';
import { ensureCertificate } from '../src/tls/cert-store.ts';
import { startFakeUpstream, type FakeState } from './fake-upstream.ts';
import { assertSameShape, fixture, memoryStorage, silentLog } from './helpers.ts';
import { call, events, until } from './https-client.ts';

// Everything here is made up: the repository is public.
const MIN = 60_000;
const now = Date.now();
const DESK = 'thread_demo_front_desk';
const MAIN = 'thread_demo_main';
const CHILD = 'thread_demo_phone';
const TEAM_A = 'thread_demo_team_a';
const TEAM_B = 'thread_demo_team_b';
const OLD = 'thread_demo_old';
const OPTIONAL = new Set(['executionId', 'invocationId', 'model', 'tone', 'fields', 'links', 'actions']);

let seq = 0;
function msg(threadId: string, kind: 'owner' | string, at: number, extra: Record<string, unknown> = {}) {
  const id = `${String(at).padStart(16, '0')}-${String(++seq).padStart(6, '0')}-0000demo`;
  return kind === 'owner'
    ? { id, timestamp: at, content: `示例：主人第 ${seq} 句`, type: 'user', from: { kind: 'user', userId: 'default-user' }, catId: null, ...extra }
    : { id, timestamp: at, content: `示例：猫第 ${seq} 句`, type: 'assistant', from: { kind: 'agent', catId: kind }, catId: kind, ...extra };
}

const card = {
  v: 1,
  id: 'b1',
  kind: 'card',
  title: '你不在时',
  tone: 'info',
  bodyMarkdown: '- 示例推理优化：A 队在跑。[这件事的 2 条线](/group/group:demo_inference)',
  fields: [{ label: '等你', value: '1 件' }],
  links: [{ label: '等你的那件', threadId: CHILD, messageId: 'msg_demo_mention' }],
};

function state(frontDeskThreadId: string | null = DESK): FakeState {
  return {
    cats: [
      { id: 'opus55', displayName: '示例布偶', nickname: '宪宪', variantLabel: 'Opus 5.5', avatar: '/avatars/opus.png' },
      { id: 'codex61-sol', displayName: '示例缅因', nickname: '小太阳', variantLabel: 'GPT-6.1 Sol', avatar: '/avatars/none.png' },
    ],
    threads: [
      { id: DESK, title: '猫猫球', pinned: true, threadKind: 'concierge', lastActiveAt: now - MIN / 2, createdAt: now - 1000 * MIN, participants: ['codex61-sol'] },
      { id: MAIN, title: '「总」家里的大事', pinned: false, lastActiveAt: now - MIN, createdAt: now - 100 * MIN, participants: ['opus55'], unreadCount: 0 },
      { id: CHILD, title: '示例：手机 App 第一版', parentThreadId: MAIN, lastActiveAt: now - 2 * MIN, createdAt: now - 50 * MIN, participants: ['opus55'] },
      { id: TEAM_A, title: '「攻坚」示例推理优化｜A 队', lastActiveAt: now - 3 * MIN, createdAt: now - 90 * MIN, participants: ['codex61-sol'] },
      { id: TEAM_B, title: '「攻坚」示例推理优化｜B 队', lastActiveAt: now - 4 * MIN, createdAt: now - 80 * MIN, participants: ['codex61-sol'] },
      { id: OLD, title: '示例：很久以前', lastActiveAt: now - 20 * 24 * 60 * MIN, createdAt: now - 30 * 24 * 60 * MIN, participants: ['opus55'] },
      { id: 'thread_demo_system', title: 'system', lastActiveAt: now, systemKind: 'x' },
    ],
    messages: new Map<string, any[]>([
      [DESK, [msg(DESK, 'owner', now - 2 * MIN), msg(DESK, 'codex61-sol', now - MIN, { extra: { rich: { v: 1, blocks: [card] } } })]],
      [MAIN, [msg(MAIN, 'owner', now - 10 * MIN), msg(MAIN, 'opus55', now - 9 * MIN), msg(MAIN, 'owner', now - 5 * MIN), msg(MAIN, 'opus55', now - 4 * MIN)]],
      [TEAM_A, [msg(TEAM_A, 'owner', now - 30 * MIN), msg(TEAM_A, 'codex61-sol', now - 29 * MIN)]],
      [TEAM_B, [msg(TEAM_B, 'owner', now - 60 * MIN)]],
    ]),
    executions: [
      { executionId: 'exec_demo_child', turnInvocationId: 'inv_demo_child', threadId: CHILD, catId: 'opus55', startedAt: now - 3 * MIN, cancelability: { state: 'cancelable' } },
    ],
    groups: [{ id: 'demo_inference', name: '示例推理优化', threadIds: [TEAM_A, TEAM_B] }],
    decisions: [
      {
        decisionRef: 'mention:demo',
        kind: 'user_mention',
        summary: '提到你',
        userMention: { threadId: CHILD, threadTitle: '示例：手机 App 第一版', messageId: 'msg_demo_mention', catId: 'opus55', content: '示例：要不要先这样做？回一句「好」就行', timestamp: now - 2 * MIN },
      },
    ],
    frontDeskThreadId,
    conciergeConfig: { displayName: '猫猫球', dutyCatProfileId: 'codex61-sol', enabled: true },
    cancel: () => ({ status: 200, body: { ok: true, cancelled: true } }),
  };
}

async function boot(fake: FakeState) {
  const upstream = await startFakeUpstream(fake);
  const dataPath = await mkdtemp(join(tmpdir(), 'mg-int-'));
  const storage = memoryStorage();
  const host = { dataPath, storage, config: { get: async () => undefined }, log: silentLog };
  const definition = createMobileGatewayPlugin({ upstreamBase: upstream.url, webBase: upstream.url, bindHost: '127.0.0.1', listenPort: 0 }).create();
  const settings = definition.settings(host);
  const activation = await definition.start(host);
  const rows = (await settings.actions['mobile.devices']!({})) as any;
  const port = Number(/:(\d+)$|端口 (\d+)/.exec(rows.data.rows[0].detail)!.slice(1).find(Boolean));
  const pairKey = async () => {
    const { code } = await new DeviceRegistry(storage).createPairCode();
    return (await call(port, 'POST', '/v1/pair', { body: { code, deviceName: '示例 iPhone', platform: 'ios' } })).body;
  };
  const close = async () => {
    await activation.stop();
    await upstream.close();
    await rm(dataPath, { recursive: true, force: true });
  };
  return { upstream, dataPath, storage, settings, port, rows, pairKey, close };
}

const deltaSample = { conversationId: 'c', streamId: 's', catId: 'k', text: 't', mode: 'append' };
const messageSample = () => ({ conversationId: 'c', message: fixture('conversation.json').messages[2], replacesStreamId: null });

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

  await t.test('home opens on the front desk and keeps the corner-list data in the fixture shape', async () => {
    const res = await call(port, 'GET', '/v1/home', { key });
    assert.equal(res.status, 200);
    const home = res.body;
    const expected = fixture('home.json');
    assertSameShape({ ...home, talking: [] }, { ...expected, talking: [] }, '$', OPTIONAL);
    const convSlot = expected.talking.find((s: any) => s.kind === 'conversation');
    const groupSlot = expected.talking.find((s: any) => s.kind === 'group');
    for (const slot of home.talking) assertSameShape(slot, slot.kind === 'group' ? groupSlot : convSlot, '$.talking', OPTIONAL);
    assert.deepEqual(home.frontDesk, {
      conversationId: DESK,
      displayName: '猫猫球',
      dutyCat: { id: 'codex61-sol', name: '小太阳', model: 'GPT-6.1 Sol', avatarUrl: '/v1/avatars/codex61-sol' },
    });
    assert.deepEqual(home.composeTarget, expected.composeTarget);
    // The front desk is the home itself, so the corner list does not repeat it.
    assert.deepEqual(home.talking.map((s: any) => s.id), [MAIN, 'group:demo_inference']);
    const main = home.talking[0];
    assert.deepEqual([main.cat.name, main.cat.model, main.cat.avatarUrl, main.running, main.status.kind], ['宪宪', 'Opus 5.5', '/v1/avatars/opus55', 1, 'replied']);
    const group = home.talking[1];
    assert.deepEqual([group.name, group.conversationCount, group.latest.id, group.latest.cat.name], ['示例推理优化', 2, TEAM_A, '小太阳']);
    assert.deepEqual(home.working.map((w: any) => [w.id, w.parentId]), [[CHILD, MAIN]]);
    assert.deepEqual([home.needsYou[0].kind, home.needsYou[0].conversationId, home.needsYou[0].choices], ['mention', CHILD, null]);
    assert.deepEqual(upstream.conciergeWrites, []);
  });

  await t.test('conversations, cards, older messages, children and groups read in the fixture shapes', async () => {
    const desk = await call(port, 'GET', `/v1/conversations/${DESK}`, { key });
    assert.equal(desk.status, 200);
    const expected = fixture('conversation.json');
    assertSameShape({ ...desk.body, messages: [] }, { ...expected, messages: [] }, '$', OPTIONAL);
    for (const m of desk.body.messages)
      assertSameShape(m, expected.messages.find((e: any) => e.author.kind === m.author.kind), '$.messages', OPTIONAL);
    const deskCard = desk.body.messages[1].blocks[0];
    assert.deepEqual(deskCard, {
      kind: 'card',
      title: '你不在时',
      body: card.bodyMarkdown,
      tone: 'info',
      fields: [{ label: '等你', value: '1 件' }],
      links: [{ label: '等你的那件', conversationId: CHILD, messageId: 'msg_demo_mention' }],
    });
    const res = await call(port, 'GET', `/v1/conversations/${MAIN}`, { key });
    assert.deepEqual(res.body.children, { total: 1, running: 1 });
    assert.equal(res.body.messages.length, 4);
    assert.ok(res.body.messages.every((m: any) => Array.isArray(m.blocks)));
    const older = await call(port, 'GET', `/v1/conversations/${MAIN}/messages?before=${encodeURIComponent(res.body.messages[1].id)}&limit=5`, { key });
    assert.deepEqual(older.body, { messages: [res.body.messages[0]], hasMore: false });
    const children = await call(port, 'GET', `/v1/conversations/${MAIN}/children`, { key });
    assert.deepEqual([children.body.conversationId, children.body.total, children.body.running], [MAIN, 1, 1]);
    assert.deepEqual(children.body.conversations.map((c: any) => [c.id, c.status.kind, c.status.executionId, c.status.invocationId]), [
      [CHILD, 'thinking', 'exec_demo_child', 'inv_demo_child'],
    ]);
    const group = await call(port, 'GET', '/v1/groups/group%3Ademo_inference', { key });
    assertSameShape(group.body, fixture('group.json'), '$', OPTIONAL);
    assert.deepEqual(group.body.conversations.map((c: any) => c.id), [TEAM_A, TEAM_B]);
    const all = await call(port, 'GET', '/v1/conversations?scope=all', { key });
    assert.deepEqual(all.body.conversations.map((c: any) => c.id), [DESK, MAIN, CHILD, TEAM_A, TEAM_B, OLD]);
    assert.equal(all.body.nextCursor, null);
    const missing = await call(port, 'GET', '/v1/conversations/thread_demo_missing', { key });
    assert.deepEqual([missing.status, missing.body.code], [404, 'conversation_not_found']);
  });

  await t.test('live: the front desk always gets messages; others only when open; delta then the final message', async () => {
    await until(async () => (await upstream.roomSize(`thread:${DESK}`)) > 0 && (await upstream.roomSize(`thread:${MAIN}`)) > 0);
    const sse = events(port, key);
    await new Promise((r) => setTimeout(r, 50));
    // Nobody has MAIN open: its new reply is not pushed as a message.
    upstream.state.messages.get(MAIN)!.push(msg(MAIN, 'opus55', Date.now(), { content: '示例：后台的回话' }));
    upstream.io.to(`thread:${MAIN}`).emit('agent_message', { type: 'done', catId: 'opus55', threadId: MAIN, isFinal: true, timestamp: Date.now() });
    // The front desk always is.
    upstream.state.messages.get(DESK)!.push(msg(DESK, 'codex61-sol', Date.now(), { content: '示例：前台的新消息', extra: { rich: { v: 1, blocks: [{ kind: 'checklist', title: '示例清单', items: [{ id: 'a', text: 'x' }] }] } } }));
    upstream.io.to(`thread:${DESK}`).emit('agent_message', { type: 'done', catId: 'codex61-sol', threadId: DESK, isFinal: true, timestamp: Date.now() });
    const deskMessage = await sse.waitFor((e) => e.event === 'message' && e.data.conversationId === DESK);
    assert.equal(deskMessage.data.message.text, '示例：前台的新消息');
    assert.deepEqual(deskMessage.data.message.blocks, [{ kind: 'unsupported', title: '示例清单' }]);
    assertSameShape({ ...deskMessage.data, message: { ...deskMessage.data.message, blocks: [] } }, messageSample(), '$', OPTIONAL);
    await new Promise((r) => setTimeout(r, 400));
    assert.ok(!sse.list().some((e) => e.event === 'message' && e.data.conversationId === MAIN));

    await call(port, 'POST', '/v1/focus', { key, body: { conversationId: MAIN } });
    await new Promise((r) => setTimeout(r, 50));
    const room = upstream.io.to(`thread:${MAIN}`);
    room.emit('agent_message', { type: 'status', catId: 'opus55', threadId: MAIN, content: '在读示例稿', invocationId: 'exec_demo_main', turnInvocationId: 'inv_demo_main' });
    const status = await sse.waitFor((e) => e.event === 'status' && e.data.conversationId === MAIN && e.data.status.kind === 'working');
    assert.deepEqual(status.data.status, { kind: 'working', text: '在读示例稿', at: status.data.status.at, executionId: 'exec_demo_main', invocationId: 'inv_demo_main' });
    room.emit('agent_message', { type: 'text', catId: 'opus55', threadId: MAIN, content: '好，', invocationId: 'exec_demo_main', turnInvocationId: 'inv_demo_main' });
    room.emit('agent_message', { type: 'text', catId: 'opus55', threadId: MAIN, content: '马上。', invocationId: 'exec_demo_main', turnInvocationId: 'inv_demo_main' });
    const delta = await sse.waitFor((e) => e.event === 'delta' && e.data.text === '马上。');
    assertSameShape(delta.data, deltaSample);
    upstream.state.messages.get(MAIN)!.push(msg(MAIN, 'opus55', Date.now(), { content: '好，马上。' }));
    room.emit('agent_message', { type: 'done', catId: 'opus55', threadId: MAIN, isFinal: true, invocationId: 'exec_demo_main' });
    const final = await sse.waitFor((e) => e.event === 'message' && e.data.message.text === '好，马上。');
    assert.equal(final.data.replacesStreamId, delta.data.streamId);
    const replied = await sse.waitFor((e) => e.event === 'status' && e.data.conversationId === MAIN && e.data.status.kind === 'replied');
    assert.deepEqual(Object.keys(replied.data.status).sort(), ['at', 'kind', 'text']);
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

  await t.test('send: clientId dedupes and the owner message echoes with its clientId', async () => {
    const sse = events(port, key);
    const clientId = '6F1C2B9E-2D4A-4C1B-9E0A-1B2C3D4E5F60';
    const body = { clientId, text: '示例：B 队那边怎么样' };
    const first = await call(port, 'POST', `/v1/conversations/${TEAM_B}/messages`, { key, body });
    const second = await call(port, 'POST', `/v1/conversations/${TEAM_B}/messages`, { key, body });
    assert.equal(first.status, 202);
    assert.deepEqual(second.body, first.body);
    assert.equal(first.body.clientId, clientId);
    assert.equal(upstream.posts.length, 1);
    assert.equal(upstream.posts[0].body.idempotencyKey, clientId.toLowerCase());
    assert.ok(upstream.posts[0].csrf);
    const echo = await sse.waitFor((e) => e.event === 'message' && e.data.message.clientId === clientId);
    assert.deepEqual([echo.data.message.id, echo.data.message.author, echo.data.message.blocks], [first.body.messageId, { kind: 'user' }, []]);
    const home = await sse.waitFor((e) => e.event === 'home' && e.data.talking.some((s: any) => s.kind === 'group' && s.latest.id === TEAM_B));
    assert.equal(home.data.composeTarget.conversationId, DESK);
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

  await t.test('an API restart re-sessions, rejoins the front desk room and tells phones to reset', async () => {
    const sse = events(port, key);
    await new Promise((r) => setTimeout(r, 50));
    upstream.restart();
    await sse.waitFor((e) => e.event === 'reset', 10_000);
    await until(async () => (await upstream.roomSize(`thread:${DESK}`)) > 0, 10_000);
    assert.equal((await call(port, 'GET', '/v1/home', { key })).status, 200);
    sse.close();
  });

  await t.test('revoking a device in settings closes its stream and its key stops working', async () => {
    const sse = events(port, key);
    await new Promise((r) => setTimeout(r, 50));
    const result = (await settings.actions['mobile.revoke']!({ input: { deviceId } })) as any;
    assert.equal(result.render, 'rows');
    assert.equal(result.data.rows.length, 1); // only the gateway row is left
    await until(() => sse.closed);
    const res = await call(port, 'GET', '/v1/home', { key });
    assert.deepEqual([res.status, res.body.code], [401, 'device_unknown']);
    assert.deepEqual(upstream.conciergeWrites, []);
  });
});

test('without a front desk the home says so and the gateway does not create one', async (t) => {
  const fake = state(null);
  fake.threads = fake.threads.filter((x) => x.id !== DESK);
  fake.messages.delete(DESK);
  const g = await boot(fake);
  t.after(g.close);
  const { deviceKey } = await g.pairKey();
  const home = (await call(g.port, 'GET', '/v1/home', { key: deviceKey })).body;
  assert.equal(home.frontDesk, null);
  assert.deepEqual(home.composeTarget, { conversationId: MAIN, label: '对「总 · 宪宪」说' });
  assert.deepEqual(g.upstream.conciergeWrites, []);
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
