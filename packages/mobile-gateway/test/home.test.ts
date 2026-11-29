// Home is the owner's 「首页」 thread label (protocol v1, "What the app shows"): titles are only names,
// the phone switches the label with PUT /v1/conversations/:id/home, a renamed label stays home, and a
// label a cat sets is picked up. All data is made up: the repository is public.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createMobileGatewayPlugin } from '../src/index.ts';
import { HOME_LABEL_COLOR } from '../src/model/home-label.ts';
import { DeviceRegistry } from '../src/pairing/devices.ts';
import { HOME_LABEL_KEY } from '../src/state/home-label-keeper.ts';
import { startFakeUpstream, type FakeState } from './fake-upstream.ts';
import { memoryStorage, silentLog } from './helpers.ts';
import { call, events, until } from './https-client.ts';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const now = Date.now();
const HOME = 'lbl_demo_home';
const WORK = 'lbl_demo_work';
const MAIN = 'thread_demo_home_main'; // on home, no tag in the title
const LEARN = 'thread_demo_home_learn'; // on home, titled 「学习」示例
const TAGGED = 'thread_demo_tagged'; // 「指挥」 title, no labels field at all
const TAGGED_LEARN = 'thread_demo_tagged_learn'; // 「学习」 title, empty labels
const PLAIN = 'thread_demo_home_plain'; // another label only

let seq = 0;
function msg(threadId: string, kind: 'owner' | string, at: number, extra: Record<string, unknown> = {}) {
  const id = `${String(at).padStart(16, '0')}-${String(++seq).padStart(6, '0')}-0000demo`;
  return kind === 'owner'
    ? { id, timestamp: at, content: `示例：主人第 ${seq} 句`, type: 'user', from: { kind: 'user', userId: 'default-user' }, catId: null, ...extra }
    : { id, timestamp: at, content: `示例：猫第 ${seq} 句`, type: 'assistant', from: { kind: 'agent', catId: kind }, catId: kind, threadId, ...extra };
}

const label = (id: string, name: string, color = '#3D7BE8') => ({ id, name, color, sortOrder: 0, createdBy: 'default-user', createdAt: now - 90 * DAY });

function state(withHomeLabel: boolean): FakeState {
  const home = withHomeLabel ? [HOME] : [];
  const threads = [
    { id: MAIN, title: '示例：家里的大事', lastActiveAt: now - MIN, participants: ['opus55'], labels: home },
    { id: LEARN, title: '「学习」示例', lastActiveAt: now - 2 * MIN, participants: ['opus55'], labels: [WORK, ...home] },
    { id: TAGGED, title: '「指挥」示例没有标签', lastActiveAt: now - 3 * MIN, participants: ['opus55'] },
    { id: TAGGED_LEARN, title: '「学习」示例也没有标签', lastActiveAt: now - 4 * MIN, participants: ['opus55'], labels: [] },
    { id: PLAIN, title: '示例：普通的线', lastActiveAt: now - 5 * MIN, participants: ['opus55'], labels: [WORK] },
  ];
  return {
    cats: [{ id: 'opus55', nickname: '宪宪', variantLabel: 'Opus 5.5' }],
    labels: [...(withHomeLabel ? [label(HOME, '首页', HOME_LABEL_COLOR)] : []), label(WORK, '示例：工作')],
    threads,
    // The owner spoke in every one, newest first in list order: all five are corner-list slots (rooms joined).
    messages: new Map(threads.map((t, i) => [t.id, [msg(t.id, 'owner', now - (10 + i) * MIN), msg(t.id, 'opus55', now - (9 + i) * MIN)]])),
    executions: [],
    groups: [],
    decisions: [],
    cancel: () => ({ status: 200, body: {} }),
  };
}

async function boot(fake: FakeState) {
  const upstream = await startFakeUpstream(fake);
  const dataPath = await mkdtemp(join(tmpdir(), 'mg-home-'));
  const storage = memoryStorage();
  const host = { dataPath, storage, config: { get: async () => undefined }, log: silentLog };
  let activation: { stop(): Promise<void> } | null = null;
  const g = {
    upstream,
    storage,
    port: 0,
    key: '',
    /** Stop the gateway and start a new one on the same plugin storage and data directory. */
    async restart() {
      await activation?.stop();
      await start();
    },
    async close() {
      await activation?.stop();
      await upstream.close();
      await rm(dataPath, { recursive: true, force: true });
    },
    thread: (id: string) => upstream.state.threads.find((t) => t.id === id),
    home: async () => (await call(g.port, 'GET', '/v1/home', { key: g.key })).body,
    all: async () => (await call(g.port, 'GET', '/v1/conversations?scope=all', { key: g.key })).body.conversations as any[],
    put: (id: string, body: unknown) => call(g.port, 'PUT', `/v1/conversations/${id}/home`, { key: g.key, body }),
  };
  async function start() {
    const definition = createMobileGatewayPlugin({ upstreamBase: upstream.url, webBase: upstream.url, bindHost: '127.0.0.1', listenPort: 0 }).create();
    const settings = definition.settings(host);
    activation = await definition.start(host);
    const rows = (await settings.actions['mobile.devices']!({})) as any;
    g.port = Number(/:(\d+)$|端口 (\d+)/.exec(rows.data.rows[0].detail)!.slice(1).find(Boolean));
  }
  await start();
  const { code } = await new DeviceRegistry(storage).createPairCode();
  g.key = (await call(g.port, 'POST', '/v1/pair', { body: { code, deviceName: '示例 iPhone', platform: 'ios' } })).body.deviceKey;
  assert.ok(g.key);
  return g;
}

const onHome = (home: any) => [...home.lines, ...home.olderLines].map((c: any) => c.id).sort();

test('home is the 「首页」 label, switched from the phone', async (t) => {
  const g = await boot(state(true));
  t.after(g.close);

  await t.test('titles are only names: a 「指挥」 or 「学习」 title without the label is plain; a labelled one is lead whatever its title', async () => {
    const home = await g.home();
    assert.deepEqual(home.lines.map((c: any) => [c.id, c.presentation]), [[MAIN, 'lead'], [LEARN, 'lead']]);
    assert.deepEqual(home.olderLines, []);
    assert.equal(home.composeTarget.conversationId, MAIN);
    assert.deepEqual((await g.all()).map((c) => [c.id, c.presentation]), [
      [MAIN, 'lead'],
      [LEARN, 'lead'],
      [TAGGED, 'plain'],
      [TAGGED_LEARN, 'plain'],
      [PLAIN, 'plain'],
    ]);
  });

  await t.test('PUT on adds only the home label to a fresh read of the labels; PUT off removes only it; home follows', async () => {
    const sse = events(g.port, g.key);
    await new Promise((r) => setTimeout(r, 50));
    // A label someone added that the gateway has not seen: the whole-set write must keep it.
    g.upstream.state.labels!.push(label('lbl_demo_fresh', '示例：刚加的'));
    g.thread(PLAIN).labels = [WORK, 'lbl_demo_fresh'];
    const on = await g.put(PLAIN, { onHome: true });
    assert.deepEqual([on.status, on.body], [200, { conversationId: PLAIN, onHome: true }]);
    assert.deepEqual(g.thread(PLAIN).labels, [WORK, 'lbl_demo_fresh', HOME]);
    assert.ok(g.upstream.threadPatches.at(-1).csrf);
    const shown = await sse.waitFor((e) => e.event === 'home' && e.data.lines.some((c: any) => c.id === PLAIN));
    assert.equal(shown.data.lines.find((c: any) => c.id === PLAIN).presentation, 'lead');
    assert.ok(onHome(await g.home()).includes(PLAIN));

    const patches = g.upstream.threadPatches.length;
    const again = await g.put(PLAIN, { onHome: true });
    assert.deepEqual([again.status, again.body], [200, { conversationId: PLAIN, onHome: true }]);
    assert.equal(g.upstream.threadPatches.length, patches); // already on home: nothing written

    const off = await g.put(PLAIN, { onHome: false });
    assert.deepEqual([off.status, off.body], [200, { conversationId: PLAIN, onHome: false }]);
    assert.deepEqual(g.thread(PLAIN).labels, [WORK, 'lbl_demo_fresh']);
    await sse.waitFor((e) => e.event === 'home' && Number(e.id) > Number(shown.id) && !onHome(e.data).includes(PLAIN));
    assert.equal((await call(g.port, 'GET', `/v1/conversations/${PLAIN}`, { key: g.key })).body.conversation.presentation, 'plain');
    sse.close();
  });

  await t.test('bad bodies are 400 bad_request, unknown conversations 404, and nothing is written', async () => {
    const before = [g.upstream.threadPatches.length, g.upstream.labelWrites.length];
    for (const body of [{}, { onHome: 'yes' }, { onHome: null }, { onHome: 1 }]) {
      const res = await g.put(MAIN, body);
      assert.deepEqual([res.status, res.body.code], [400, 'bad_request'], JSON.stringify(body));
    }
    const missing = await g.put('thread_demo_missing', { onHome: true });
    assert.deepEqual([missing.status, missing.body.code], [404, 'conversation_not_found']);
    const anonymous = await call(g.port, 'PUT', `/v1/conversations/${MAIN}/home`, { body: { onHome: false } });
    assert.deepEqual([anonymous.status, anonymous.body.code], [401, 'device_unknown']);
    assert.deepEqual([g.upstream.threadPatches.length, g.upstream.labelWrites.length], before);
    assert.deepEqual(g.thread(MAIN).labels, [HOME]);
  });

  await t.test('acceptance: 「学习」示例 taken off home stays off whatever its title, and comes back when put back', async () => {
    const off = await g.put(LEARN, { onHome: false });
    assert.deepEqual(off.body, { conversationId: LEARN, onHome: false });
    const home = await g.home();
    assert.ok(!home.lines.some((c: any) => c.id === LEARN));
    assert.ok(!home.olderLines.some((c: any) => c.id === LEARN));
    const listed = (await g.all()).find((c) => c.id === LEARN);
    assert.deepEqual([listed?.title, listed?.presentation], ['「学习」示例', 'plain']);
    assert.deepEqual(g.thread(LEARN).labels, [WORK]);
    const on = await g.put(LEARN, { onHome: true });
    assert.deepEqual(on.body, { conversationId: LEARN, onHome: true });
    assert.ok((await g.home()).lines.some((c: any) => c.id === LEARN && c.presentation === 'lead'));
    assert.deepEqual(g.thread(LEARN).labels, [WORK, HOME]);
  });

  await t.test('a renamed home label stays home, also after a restart, even with another label now named 首页', async () => {
    g.upstream.state.labels!.find((l) => l.id === HOME).name = '示例：常看';
    g.upstream.state.labels!.push(label('lbl_demo_decoy', '首页'));
    const writes = g.upstream.labelWrites.length;
    const on = await g.put(TAGGED, { onHome: true });
    assert.deepEqual(on.body, { conversationId: TAGGED, onHome: true });
    assert.deepEqual(g.thread(TAGGED).labels, [HOME]); // the remembered id, not the decoy
    assert.equal(g.upstream.labelWrites.length, writes);
    assert.deepEqual(onHome(await g.home()), [MAIN, LEARN, TAGGED].sort());
    assert.deepEqual(g.storage.entries.get(HOME_LABEL_KEY)?.value, { labelId: HOME });

    await g.restart(); // a new gateway on the same storage: nothing in memory, the label is found by its id
    assert.deepEqual(onHome(await g.home()), [MAIN, LEARN, TAGGED].sort());
    assert.equal((await g.all()).find((c) => c.id === TAGGED)?.presentation, 'lead');
  });

  await t.test('a label a cat sets directly in the API reaches home once that conversation gets a new message', async () => {
    await until(async () => (await g.upstream.roomSize(`thread:${TAGGED_LEARN}`)) > 0);
    g.thread(TAGGED_LEARN).labels = [HOME]; // as cat_cafe_set_thread_metadata would: the host sends no event
    assert.ok(!onHome(await g.home()).includes(TAGGED_LEARN));
    const sse = events(g.port, g.key);
    await new Promise((r) => setTimeout(r, 50));
    g.upstream.state.messages.get(TAGGED_LEARN)!.push(msg(TAGGED_LEARN, 'opus55', Date.now(), { content: '示例：这件事我来跟' }));
    g.upstream.io.to(`thread:${TAGGED_LEARN}`).emit('thread_message_appended', { threadId: TAGGED_LEARN });
    const shown = await sse.waitFor((e) => e.event === 'home' && e.data.lines.some((c: any) => c.id === TAGGED_LEARN));
    assert.equal(shown.data.lines.find((c: any) => c.id === TAGGED_LEARN).presentation, 'lead');
    sse.close();
  });
});

test('with no home label, home is empty and the first PUT on creates 「首页」, then labels the conversation', async (t) => {
  const g = await boot(state(false));
  t.after(g.close);
  const home = await g.home();
  assert.deepEqual([home.lines, home.olderLines, home.composeTarget], [[], [], null]);

  const off = await g.put(LEARN, { onHome: false }); // nothing to remove: nothing written
  assert.deepEqual([off.status, off.body], [200, { conversationId: LEARN, onHome: false }]);
  assert.deepEqual([g.upstream.labelWrites.length, g.upstream.threadPatches.length], [0, 0]);

  const on = await g.put(LEARN, { onHome: true });
  assert.deepEqual([on.status, on.body], [200, { conversationId: LEARN, onHome: true }]);
  assert.equal(g.upstream.labelWrites.length, 1);
  assert.deepEqual(g.upstream.labelWrites[0].body, { name: '首页', color: HOME_LABEL_COLOR });
  assert.ok(g.upstream.labelWrites[0].csrf);
  const created = g.upstream.state.labels!.find((l) => l.name === '首页');
  assert.deepEqual(g.thread(LEARN).labels, [WORK, created.id]);
  assert.deepEqual(onHome(await g.home()), [LEARN]);
  assert.deepEqual(g.storage.entries.get(HOME_LABEL_KEY)?.value, { labelId: created.id });

  await g.put(PLAIN, { onHome: true }); // the second one reuses it
  assert.equal(g.upstream.labelWrites.length, 1);
  assert.deepEqual(g.thread(PLAIN).labels, [WORK, created.id]);
  assert.deepEqual(onHome(await g.home()), [LEARN, PLAIN].sort());
});

test('a 「首页」 label the owner made on the web since the last poll is used, not duplicated', async (t) => {
  const g = await boot(state(false));
  t.after(g.close);
  g.upstream.state.labels!.push(label('lbl_demo_web', '首页'));
  const on = await g.put(MAIN, { onHome: true });
  assert.deepEqual(on.body, { conversationId: MAIN, onHome: true });
  assert.equal(g.upstream.labelWrites.length, 0);
  assert.deepEqual(g.thread(MAIN).labels, ['lbl_demo_web']);
  assert.deepEqual(onHome(await g.home()), [MAIN]);
});
