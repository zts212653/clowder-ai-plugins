// Two owner labels (protocol v1, "What the app shows"): 「首页」 pins a conversation to home (the phone
// switches it with PUT /v1/conversations/:id/home; a pin shows at once, before the host ranks again)
// and 「指挥」 makes it a lead conversation. Titles are only names, the labels are the ones carrying
// those names now (as on the desktop), and a label a cat sets is picked up. All data is made up: the
// repository is public.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createMobileGatewayPlugin } from '../src/index.ts';
import { HOME_LABEL_COLOR } from '../src/model/labels.ts';
import { DeviceRegistry } from '../src/pairing/devices.ts';
import { hostStar, startFakeUpstream, type FakeState } from './fake-upstream.ts';
import { memoryStorage, silentLog } from './helpers.ts';
import { call, events, until } from './https-client.ts';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const now = Date.now();
const HOME = 'lbl_demo_home';
const LEAD = 'lbl_demo_lead';
const WORK = 'lbl_demo_work';
const MAIN = 'thread_demo_home_main'; // pinned and lead, no tag in the title
const LEARN = 'thread_demo_home_learn'; // pinned only, titled 「学习」示例: plain
const TAGGED = 'thread_demo_tagged'; // 「指挥」 title, no labels field at all
const TAGGED_LEARN = 'thread_demo_tagged_learn'; // 「学习」 title, empty labels
const PLAIN = 'thread_demo_home_plain'; // another label only; the host ranks it 14th (folded)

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
    { id: MAIN, title: '示例：家里的大事', lastActiveAt: now - MIN, participants: ['opus55'], labels: [...home, LEAD] },
    { id: LEARN, title: '「学习」示例', lastActiveAt: now - 2 * MIN, participants: ['opus55'], labels: [WORK, ...home] },
    { id: TAGGED, title: '「指挥」示例没有标签', lastActiveAt: now - 3 * MIN, participants: ['opus55'] },
    { id: TAGGED_LEARN, title: '「学习」示例也没有标签', lastActiveAt: now - 4 * MIN, participants: ['opus55'], labels: [] },
    { id: PLAIN, title: '示例：普通的线', lastActiveAt: now - 5 * MIN, participants: ['opus55'], labels: [WORK] },
  ];
  return {
    cats: [{ id: 'opus55', nickname: '宪宪', variantLabel: 'Opus 5.5' }],
    labels: [...(withHomeLabel ? [label(HOME, '首页', HOME_LABEL_COLOR)] : []), label(LEAD, '「指挥」'), label(WORK, '示例：工作')],
    threads,
    // The owner spoke in every one, newest first in list order: all five are corner-list slots (rooms joined).
    messages: new Map(threads.map((t, i) => [t.id, [msg(t.id, 'owner', now - (10 + i) * MIN), msg(t.id, 'opus55', now - (9 + i) * MIN)]])),
    executions: [],
    groups: [],
    // The host's ranking stays as it is for the whole test: every pin below shows before it ranks again.
    constellation: {
      v: 1,
      generatedAt: now - MIN,
      allCount: 5,
      stars: [hostStar(MAIN, 1, { ownerLastAt: now - 10 * MIN }), hostStar(LEARN, 2, { ownerLastAt: now - 11 * MIN }), hostStar(PLAIN, 14, { ownerLastAt: now - 14 * MIN })],
      waiting: [],
    },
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
    /** A pin or unpin; a 200 always carries the write's run and version, kept apart so bodies compare as before. */
    put: async (id: string, body: unknown) => {
      const res = await call(g.port, 'PUT', `/v1/conversations/${id}/home`, { key: g.key, body });
      if (res.status !== 200) return { ...res, run: undefined, version: undefined };
      assert.ok(Number.isSafeInteger(res.body.run) && Number.isSafeInteger(res.body.version), `run and version in ${JSON.stringify(res.body)}`);
      const { run, version, ...rest } = res.body;
      return { ...res, body: rest, run: run as number, version: version as number };
    },
    /** The full list's pinned conversations, sorted. */
    pinned: async () => (await g.all()).filter((c) => c.homePinned).map((c) => c.id).sort(),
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

const starOf = (home: any, id: string) => home.stars.find((c: any) => c.id === id);

test('「首页」 pins to home and 「指挥」 leads, switched from the phone', async (t) => {
  const g = await boot(state(true));
  t.after(g.close);

  await t.test('titles are only names: presentation follows 「指挥」 and homePinned follows 「首页」, on every list', async () => {
    const expected = [
      [MAIN, 'lead', true],
      [LEARN, 'plain', true], // only 「首页」: pinned, but plain
      [TAGGED, 'plain', false], // a 「指挥」 title is not the label
      [TAGGED_LEARN, 'plain', false],
      [PLAIN, 'plain', false],
    ];
    assert.deepEqual((await g.all()).map((c) => [c.id, c.presentation, c.homePinned]), expected);
    const home = await g.home();
    assert.deepEqual(home.stars.map((c: any) => [c.id, c.presentation, c.homePinned, c.folded]), [
      [MAIN, 'lead', true, false],
      [LEARN, 'plain', true, false],
      [PLAIN, 'plain', false, true],
    ]);
    assert.deepEqual(home.talking.map((c: any) => [c.id, c.presentation, c.homePinned]), expected);
    const header = (await call(g.port, 'GET', `/v1/conversations/${LEARN}`, { key: g.key })).body.conversation;
    assert.deepEqual([header.presentation, header.homePinned], ['plain', true]);
  });

  await t.test('PUT is one atomic toggle by name on the host, never a read-then-write of the label set: other labels survive; the star unfolds at once; PUT off undoes it', async () => {
    const sse = events(g.port, g.key);
    await new Promise((r) => setTimeout(r, 50));
    // A label the desktop added that the gateway has not seen: it survives, the gateway never writes the whole set.
    g.upstream.state.labels!.push(label('lbl_demo_fresh', '示例：刚加的'));
    g.thread(PLAIN).labels = [WORK, 'lbl_demo_fresh'];
    const reads = g.upstream.constellationReads.length;
    const threadReads = g.upstream.threadReads.length;
    const on = await g.put(PLAIN, { onHome: true });
    assert.deepEqual([on.status, on.body], [200, { conversationId: PLAIN, onHome: true }]);
    assert.deepEqual(g.upstream.threadPatches.at(-1).body, { labelByName: { name: '首页', present: true, createIfMissing: { color: HOME_LABEL_COLOR } } });
    assert.equal(g.upstream.threadReads.length, threadReads); // no read of the thread first
    assert.deepEqual(g.thread(PLAIN).labels, [WORK, 'lbl_demo_fresh', HOME]);
    assert.ok(g.upstream.threadPatches.at(-1).csrf);
    // Still ranked 14th by the host, but pinned now: on the home list, not under "更多".
    assert.deepEqual([starOf(await g.home(), PLAIN).rank, starOf(await g.home(), PLAIN).homePinned, starOf(await g.home(), PLAIN).folded], [14, true, false]);
    const shown = await sse.waitFor((e) => e.event === 'home' && starOf(e.data, PLAIN)?.folded === false);
    assert.equal(starOf(shown.data, PLAIN).homePinned, true);
    await until(() => g.upstream.constellationReads.length > reads); // the host ranks it again
    assert.ok((await g.pinned()).includes(PLAIN));

    const again = await g.put(PLAIN, { onHome: true });
    assert.deepEqual([again.status, again.body], [200, { conversationId: PLAIN, onHome: true }]);
    assert.deepEqual(g.thread(PLAIN).labels, [WORK, 'lbl_demo_fresh', HOME]); // already pinned: the host changes nothing

    const off = await g.put(PLAIN, { onHome: false });
    assert.deepEqual([off.status, off.body], [200, { conversationId: PLAIN, onHome: false }]);
    assert.deepEqual(g.upstream.threadPatches.at(-1).body, { labelByName: { name: '首页', present: false } });
    assert.deepEqual(g.thread(PLAIN).labels, [WORK, 'lbl_demo_fresh']);
    await sse.waitFor((e) => e.event === 'home' && Number(e.id) > Number(shown.id) && starOf(e.data, PLAIN)?.folded === true);
    assert.equal((await call(g.port, 'GET', `/v1/conversations/${PLAIN}`, { key: g.key })).body.conversation.homePinned, false);
    sse.close();
  });

  await t.test('a pin answers with the version of its write: above every home built before it, below every home built after', async () => {
    const sse = events(g.port, g.key);
    await new Promise((r) => setTimeout(r, 50));
    const before = await g.home();
    const on = await g.put(PLAIN, { onHome: true });
    assert.ok(on.version! > before.version, `${on.version} > ${before.version}`);
    const after = await g.home();
    assert.ok(after.version > on.version!);
    assert.deepEqual([on.run, after.run], [before.run, before.run]); // all in the gateway's one run
    assert.equal(starOf(after, PLAIN).homePinned, true); // built after the write: it shows the new label
    const event = await sse.waitFor((e) => e.event === 'home' && starOf(e.data, PLAIN)?.homePinned === true);
    assert.ok(event.data.version > on.version!);
    const off = await g.put(PLAIN, { onHome: false });
    assert.ok(off.version! > event.data.version);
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
    assert.deepEqual(g.thread(MAIN).labels, [HOME, LEAD]);
  });

  await t.test('acceptance: 「学习」示例 unpinned stays unpinned whatever its title, and comes back when pinned again', async () => {
    const off = await g.put(LEARN, { onHome: false });
    assert.deepEqual(off.body, { conversationId: LEARN, onHome: false });
    assert.equal(starOf(await g.home(), LEARN).homePinned, false);
    const listed = (await g.all()).find((c) => c.id === LEARN);
    assert.deepEqual([listed?.title, listed?.presentation, listed?.homePinned], ['「学习」示例', 'plain', false]);
    assert.deepEqual(g.thread(LEARN).labels, [WORK]);
    const on = await g.put(LEARN, { onHome: true });
    assert.deepEqual(on.body, { conversationId: LEARN, onHome: true });
    assert.equal(starOf(await g.home(), LEARN).homePinned, true);
    assert.deepEqual(g.thread(LEARN).labels, [WORK, HOME]);
  });

  await t.test('a label a cat sets directly in the API reaches home once that conversation gets a new message', async () => {
    await until(async () => (await g.upstream.roomSize(`thread:${TAGGED_LEARN}`)) > 0);
    g.thread(TAGGED_LEARN).labels = [LEAD]; // as cat_cafe_set_thread_metadata would: the host sends no event
    const slot = (home: any) => home.talking.find((c: any) => c.id === TAGGED_LEARN);
    assert.equal(slot(await g.home()).presentation, 'plain');
    const sse = events(g.port, g.key);
    await new Promise((r) => setTimeout(r, 50));
    g.upstream.state.messages.get(TAGGED_LEARN)!.push(msg(TAGGED_LEARN, 'opus55', Date.now(), { content: '示例：这件事我来跟' }));
    g.upstream.io.to(`thread:${TAGGED_LEARN}`).emit('thread_message_appended', { threadId: TAGGED_LEARN });
    await sse.waitFor((e) => e.event === 'home' && slot(e.data)?.presentation === 'lead');
    sse.close();
  });

  await t.test('a renamed label loses its meaning: the labels named 首页 and 指挥 now are used, also after a restart', async () => {
    g.upstream.state.labels!.find((l) => l.id === HOME).name = '示例：常看';
    g.upstream.state.labels!.find((l) => l.id === LEAD).name = '示例：带队';
    g.upstream.state.labels!.push(label('lbl_demo_new_home', '首页'), label('lbl_demo_new_lead', '「指挥」'));
    g.thread(TAGGED).labels = ['lbl_demo_new_lead'];
    const writes = g.upstream.labelWrites.length;
    const on = await g.put(TAGGED, { onHome: true });
    assert.deepEqual(on.body, { conversationId: TAGGED, onHome: true });
    assert.deepEqual(g.thread(TAGGED).labels, ['lbl_demo_new_lead', 'lbl_demo_new_home']); // the label named 首页 now
    assert.equal(g.upstream.labelWrites.length, writes); // found, not created
    // MAIN still carries the renamed label: it is no longer pinned, and unpinning leaves that label alone.
    const off = await g.put(MAIN, { onHome: false });
    assert.deepEqual(off.body, { conversationId: MAIN, onHome: false });
    assert.deepEqual(g.thread(MAIN).labels, [HOME, LEAD]);
    assert.deepEqual(await g.pinned(), [TAGGED]);
    const presentations = async () => Object.fromEntries((await g.all()).map((c) => [c.id, c.presentation]));
    assert.deepEqual([(await presentations())[MAIN], (await presentations())[TAGGED]], ['plain', 'lead']);

    const lastOfRun = await g.home();
    await g.restart(); // a new gateway: it reads the labels by name again
    const firstOfRun = await g.home();
    assert.equal(firstOfRun.run, lastOfRun.run + 1); // the next run, counting from 1 again
    assert.ok(firstOfRun.version < lastOfRun.version, `${firstOfRun.version} < ${lastOfRun.version}`);
    assert.deepEqual(await g.pinned(), [TAGGED]);
    assert.deepEqual([(await presentations())[MAIN], (await presentations())[TAGGED]], ['plain', 'lead']);
  });
});

test('two labels named 「首页」 and two named 「指挥」 (the web does not stop it): either counts on every list', async (t) => {
  const fake = state(true);
  fake.labels!.push(label('lbl_demo_home_2', '首页'), label('lbl_demo_lead_2', '「指挥」'));
  fake.threads.find((x) => x.id === PLAIN)!.labels = [WORK, 'lbl_demo_home_2'];
  fake.threads.find((x) => x.id === TAGGED)!.labels = ['lbl_demo_lead_2'];
  fake.threads.find((x) => x.id === MAIN)!.labels = [HOME, WORK, 'lbl_demo_home_2', LEAD];
  const g = await boot(fake);
  t.after(g.close);
  const listed = async (id: string) => (await g.all()).find((c) => c.id === id);
  assert.deepEqual([(await listed(PLAIN))?.homePinned, (await listed(TAGGED))?.presentation], [true, 'lead']);
  assert.deepEqual([starOf(await g.home(), PLAIN).homePinned, starOf(await g.home(), PLAIN).folded], [true, false]); // ranked 14th, pinned by the second one

  const off = await g.put(MAIN, { onHome: false });
  assert.deepEqual(off.body, { conversationId: MAIN, onHome: false });
  assert.deepEqual(g.thread(MAIN).labels, [WORK, LEAD]); // both 「首页」 gone, the rest kept in order
  const on = await g.put(TAGGED_LEARN, { onHome: true });
  assert.deepEqual(on.body, { conversationId: TAGGED_LEARN, onHome: true });
  assert.deepEqual(g.thread(TAGGED_LEARN).labels, [HOME]); // the first 「首页」 in the owner's list
  assert.equal(g.upstream.labelWrites.length, 0);
});

test('after a pin or an unpin the labels are read by name again: a 「首页」 renamed on the desktop no longer counts', async (t) => {
  const g = await boot(state(true));
  t.after(g.close);
  assert.equal(starOf(await g.home(), MAIN).homePinned, true);
  // On the desktop: 「首页」 renamed, a new 「首页」 made, and MAIN carries both.
  g.upstream.state.labels!.find((l) => l.id === HOME).name = '示例：常看';
  g.upstream.state.labels!.push(label('lbl_demo_new_home', '首页'));
  g.thread(MAIN).labels = [HOME, 'lbl_demo_new_home', LEAD];
  const off = await g.put(MAIN, { onHome: false });
  assert.deepEqual([off.status, off.body], [200, { conversationId: MAIN, onHome: false }]);
  assert.deepEqual(g.thread(MAIN).labels, [HOME, LEAD]); // the host removed the 「首页」 it has now
  const after = await g.home();
  assert.deepEqual([starOf(after, MAIN).homePinned, after.version > off.version!], [false, true]);
  assert.equal((await g.all()).find((c) => c.id === MAIN)?.homePinned, false);
});

test('a pin the host made is a success even when the labels read after it fails; every home after it shows the pin until the labels are read again', async (t) => {
  const g = await boot(state(false)); // no 「首页」 yet: the pin creates it, so its id is only known from a labels read
  t.after(g.close);
  g.upstream.state.labelsStatus = 503;
  const on = await g.put(LEARN, { onHome: true });
  assert.deepEqual([on.status, on.body], [200, { conversationId: LEARN, onHome: true }]);
  const created = g.upstream.state.labels!.find((l) => l.name === '首页');
  assert.deepEqual(g.thread(LEARN).labels, [WORK, created.id]);
  // The labels still do not answer: a home built after the write (higher version) must already show it.
  const during = await g.home();
  assert.deepEqual([starOf(during, LEARN).homePinned, starOf(during, LEARN).folded, during.version > on.version!], [true, false, true]);
  assert.deepEqual(await g.pinned(), [LEARN]);

  const reads = g.upstream.labelReads.length;
  delete g.upstream.state.labelsStatus; // the labels answer again: the gateway reads them once more by itself
  await until(() => g.upstream.labelReads.slice(reads).includes(200), 5000);
  assert.equal(starOf(await g.home(), LEARN).homePinned, true); // now from the label's id
  // The remembered answer is gone: the desktop unpinning it on the host shows once the thread is read again.
  g.thread(LEARN).labels = [WORK];
  assert.equal((await call(g.port, 'GET', `/v1/conversations/${LEARN}`, { key: g.key })).body.conversation.homePinned, false);
});

test('an unpin the host made shows as unpinned even when the labels read after it fails (a 「首页」 renamed on the desktop)', async (t) => {
  const g = await boot(state(true));
  t.after(g.close);
  assert.equal(starOf(await g.home(), MAIN).homePinned, true); // the gateway has read the labels as they were
  g.upstream.state.labels!.find((l) => l.id === HOME).name = '示例：常看';
  g.upstream.state.labels!.push(label('lbl_demo_new_home', '首页'));
  g.thread(MAIN).labels = [HOME, 'lbl_demo_new_home', LEAD];
  g.upstream.state.labelsStatus = 503; // the gateway still thinks the old label is 「首页」
  const off = await g.put(MAIN, { onHome: false });
  assert.deepEqual([off.status, off.body], [200, { conversationId: MAIN, onHome: false }]);
  assert.deepEqual(g.thread(MAIN).labels, [HOME, LEAD]);
  const during = await g.home();
  assert.deepEqual([starOf(during, MAIN).homePinned, during.version > off.version!], [false, true]);
  assert.equal((await g.all()).find((c) => c.id === MAIN)?.homePinned, false);
});

test('end to end: an unpin whose labels read lands late cannot clear the pin sent right after it (reviewer\'s repro)', async (t) => {
  const g = await boot(state(false)); // no 「首页」 yet: the pin creates it
  t.after(g.close);
  await g.home();
  let release!: () => void;
  let held = false;
  g.upstream.state.holdLabels = () => (held ? undefined : ((held = true), new Promise<void>((r) => (release = r))));
  const reads = g.upstream.labelReads.length;
  const unpin = g.put(LEARN, { onHome: false });
  await until(() => g.upstream.labelReads.length > reads); // its labels read is made (no 「首页」) and held
  g.upstream.state.labelsStatus = 503;
  const pin = g.put(LEARN, { onHome: true }); // the phone pins again right away
  await new Promise((r) => setTimeout(r, 150));
  release();
  const [off, on] = await Promise.all([unpin, pin]);
  assert.deepEqual([off.status, on.status, on.version! > off.version!], [200, 200, true]);
  const created = g.upstream.state.labels!.find((l) => l.name === '首页');
  assert.deepEqual(g.thread(LEARN).labels, [WORK, created.id]); // the host has it pinned
  assert.equal(starOf(await g.home(), LEARN).homePinned, true);
});

test('when a labels read changes what home shows, a home event goes out (reviewer\'s repro)', async (t) => {
  const g = await boot(state(false));
  t.after(g.close);
  await g.home();
  const sse = events(g.port, g.key);
  await new Promise((r) => setTimeout(r, 3000)); // start-up refreshes are over: only what follows publishes
  g.upstream.state.labelsStatus = 503;
  const on = await g.put(LEARN, { onHome: true }); // pinned by the answered state while the labels fail
  // Before that publish goes out: the desktop unpins it, the thread is read again (hidden by the answered state) …
  g.thread(LEARN).labels = [WORK];
  assert.equal((await call(g.port, 'GET', `/v1/conversations/${LEARN}`, { key: g.key })).body.conversation.homePinned, true);
  const pinned = await sse.waitFor((e) => e.event === 'home' && starOf(e.data, LEARN)?.homePinned === true); // published while the labels fail
  delete g.upstream.state.labelsStatus; // … and only a retry after that publish reads the labels again
  const shown = await sse.waitFor((e) => e.event === 'home' && Number(e.id) > Number(pinned.id) && starOf(e.data, LEARN)?.homePinned === false, 9000);
  assert.ok(shown.data.version > on.version!);
  assert.equal(starOf(await g.home(), LEARN).homePinned, false);
  sse.close();
});

/** Hold the first labels read that reaches the host from now on; `held` resolves when it arrived. */
function holdFirstLabelsRead(g: { upstream: { state: { holdBeforeLabels?: () => Promise<void> | undefined } } }) {
  let release!: () => void;
  let arrived!: () => void;
  const held = new Promise<void>((r) => (arrived = r));
  const gate = new Promise<void>((r) => (release = r));
  let first = true;
  g.upstream.state.holdBeforeLabels = () => {
    if (!first) return undefined;
    first = false;
    arrived();
    return gate;
  };
  return { held, release };
}

test('review r8: a labels read sent earlier but served later, with the desktop\'s new 「首页」, is the one home goes by', async (t) => {
  const g = await boot(state(true));
  t.after(g.close);
  await g.home();
  const hold = holdFirstLabelsRead(g);
  const earlier = g.put(MAIN, { onHome: false });
  await hold.held; // its labels read reached the host, which serves it later
  const later = await g.put(TAGGED_LEARN, { onHome: false });
  assert.equal(later.status, 200);
  // The desktop renames 「首页」 and makes a new one after the later write, before the held read is served.
  g.upstream.state.labels!.find((l) => l.id === HOME).name = '示例：已改名';
  g.upstream.state.labels!.push(label('lbl_demo_new_home', '首页'));
  g.thread(PLAIN).labels = [WORK, 'lbl_demo_new_home'];
  hold.release();
  assert.equal((await earlier).status, 200);
  const pinnedNow = async () => (await call(g.port, 'GET', `/v1/conversations/${PLAIN}`, { key: g.key })).body.conversation.homePinned === true;
  await until(pinnedNow, 3000); // the host's newest labels name the new 「首页」
});

test('review r8: a pin answers at once while the labels read after it hangs; home shows it, a second write is not blocked, and the read clears it later', async (t) => {
  const g = await boot(state(false));
  t.after(g.close);
  await g.home();
  const sse = events(g.port, g.key);
  await new Promise((r) => setTimeout(r, 50));
  const hold = holdFirstLabelsRead(g);
  const startedAt = Date.now();
  const on = await g.put(LEARN, { onHome: true });
  assert.deepEqual([on.status, Date.now() - startedAt < 1000], [200, true]); // the phone gives up after 10 s
  await hold.held;
  assert.equal(starOf(await g.home(), LEARN).homePinned, true); // the host has it: home says so meanwhile
  const requests = g.upstream.labelRequests();
  const again = Date.now();
  const second = await g.put(LEARN, { onHome: true }); // the same conversation: not stuck behind the hanging read
  assert.deepEqual([second.status, Date.now() - again < 1000], [200, true]);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(g.upstream.labelRequests(), requests); // one labels read at a time: the next waits for the hanging one
  g.thread(LEARN).labels = [WORK]; // the desktop unpins it meanwhile; read again, it is still hidden by the write
  assert.equal((await call(g.port, 'GET', `/v1/conversations/${LEARN}`, { key: g.key })).body.conversation.homePinned, true);
  const pinned = await sse.waitFor((e) => e.event === 'home' && starOf(e.data, LEARN)?.homePinned === true);
  hold.release();
  await until(() => g.upstream.labelRequests() === requests + 1); // then exactly one more read, after it
  const shown = await sse.waitFor((e) => e.event === 'home' && Number(e.id) > Number(pinned.id) && starOf(e.data, LEARN)?.homePinned === false, 6000);
  assert.ok(shown.data.version > second.version!);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(g.upstream.labelRequests(), requests + 1);
  sse.close();
});

/** A hold that releases on demand and tells when the held request arrived (failing the test after 10 s). */
function holdOnce() {
  let release!: () => void;
  let arrived!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const came = new Promise<void>((r) => (arrived = r));
  let used = false;
  const take = () => {
    if (used) return undefined;
    used = true;
    arrived();
    return gate;
  };
  const held = Promise.race([came, new Promise<never>((_, no) => setTimeout(() => no(new Error('the held request never came')), 10_000).unref())]);
  return { take, held, release };
}

test('review r9: an open-conversation read served after a pin and a desktop unpin is the truth: it is read again, not dropped', async (t) => {
  const fake = state(true);
  fake.threads.find((x) => x.id === LEARN)!.labels = [WORK];
  const g = await boot(fake);
  t.after(g.close);
  await g.home();
  const hold = holdOnce();
  fake.holdBeforeThread = (id) => (id === LEARN ? hold.take() : undefined);
  const reading = call(g.port, 'GET', `/v1/conversations/${LEARN}`, { key: g.key });
  await hold.held; // the open's thread read reached the host, which serves it later
  const priorReads = g.upstream.labelReads.length;
  const pin = await g.put(LEARN, { onHome: true });
  assert.equal(pin.status, 200);
  await until(() => g.upstream.labelReads.length > priorReads, 3000);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(starOf(await g.home(), LEARN).homePinned, true);
  g.thread(LEARN).labels = [WORK]; // the desktop unpins it
  hold.release();
  const result = await reading;
  assert.equal(result.status, 200);
  const homeNow = starOf(await g.home(), LEARN).homePinned;
  const reopened = await call(g.port, 'GET', `/v1/conversations/${LEARN}`, { key: g.key });
  assert.deepEqual([result.body.conversation.homePinned, homeNow, reopened.body.conversation.homePinned], [false, false, false]);
});

test('review r9: the full threads read held across a pin, served after a desktop unpin, has that thread read again', async (t) => {
  const fake = state(true);
  fake.threads.find((x) => x.id === LEARN)!.labels = [WORK];
  const g = await boot(fake);
  t.after(g.close);
  await g.home();
  await until(async () => (await g.upstream.roomSize(`thread:${MAIN}`)) > 0); // the gateway's socket is up
  const hold = holdOnce();
  fake.holdBeforeThreads = () => hold.take();
  g.upstream.restart(); // the API restarts: the gateway reconnects and reads the whole list again
  await hold.held;
  const priorReads = g.upstream.labelReads.length;
  const pin = await g.put(LEARN, { onHome: true });
  assert.equal(pin.status, 200);
  await until(() => g.upstream.labelReads.length > priorReads, 3000);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(starOf(await g.home(), LEARN).homePinned, true);
  g.thread(LEARN).labels = [WORK]; // the desktop unpins it
  hold.release(); // the list is served now: it carries the unpinned thread
  await until(async () => starOf(await g.home(), LEARN).homePinned === false, 5000);
  assert.equal((await g.all()).find((c) => c.id === LEARN)?.homePinned, false);
});

/** The host has 「首页」 on this thread now. */
const hostPinned = (g: { upstream: { state: any } }, id: string) =>
  g.upstream.state.threads.find((x: any) => x.id === id).labels.some((l: string) => g.upstream.state.labels.some((x: any) => x.id === l && x.name === '首页'));

/**
 * A pin whose PATCH is held while the phone opens the conversation: that open's thread read lands first, so
 * the pin's answer may be older than it and is not taken; the gateway reads the thread again.
 */
async function pinAcrossAnOpen(g: any, fake: FakeState) {
  const patch = holdOnce();
  fake.holdBeforePatch = (id) => (id === LEARN ? patch.take() : undefined);
  const write = g.put(LEARN, { onHome: true });
  await patch.held;
  const opened = await call(g.port, 'GET', `/v1/conversations/${LEARN}`, { key: g.key });
  assert.equal(opened.body.conversation.homePinned, false);
  return { patch, write };
}

test('review r10: the pin stands until the labels and the conversation are both read after it (labels first, re-read held)', async (t) => {
  const fake = state(false);
  const g = await boot(fake);
  t.after(g.close);
  await g.home();
  const { patch, write } = await pinAcrossAnOpen(g, fake);
  const reread = holdOnce();
  fake.holdBeforeThread = (id) => (id === LEARN ? reread.take() : undefined);
  const labelsBefore = g.upstream.labelReads.length;
  patch.release();
  await reread.held; // the answer was not taken: the thread is read again, and that read is held
  const on = await write;
  assert.equal(on.status, 200);
  await until(() => g.upstream.labelReads.length > labelsBefore, 3000);
  await new Promise((r) => setTimeout(r, 100));
  const during = await g.home(); // the labels are read, the conversation is not yet
  assert.deepEqual([hostPinned(g, LEARN), during.version > on.version!, starOf(during, LEARN).homePinned], [true, true, true]);
  reread.release();
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(starOf(await g.home(), LEARN).homePinned, true);
});

test('review r10: once the re-read lands the pin gives way to it, and the phone is told (desktop unpinned meanwhile)', async (t) => {
  const fake = state(false);
  const g = await boot(fake);
  t.after(g.close);
  await g.home();
  const sse = events(g.port, g.key);
  await new Promise((r) => setTimeout(r, 2500)); // start-up publishes are over
  const { patch, write } = await pinAcrossAnOpen(g, fake);
  const reread = holdOnce();
  fake.holdBeforeThread = (id) => (id === LEARN ? reread.take() : undefined);
  patch.release();
  await reread.held;
  const on = await write;
  const pinned = await sse.waitFor((e) => e.event === 'home' && starOf(e.data, LEARN)?.homePinned === true);
  await new Promise((r) => setTimeout(r, 2500)); // the labels read is long done; the pin still stands
  assert.equal(starOf(await g.home(), LEARN).homePinned, true);
  g.thread(LEARN).labels = [WORK]; // the desktop unpins it before the re-read is served
  reread.release();
  const shown = await sse.waitFor((e) => e.event === 'home' && Number(e.id) > Number(pinned.id) && starOf(e.data, LEARN)?.homePinned === false, 6000);
  assert.ok(shown.data.version > on.version!);
  sse.close();
});

test('review r10: when the conversation re-read fails the pin stands, it is retried after 1 s, 2 s …, and gives way once it lands', async (t) => {
  const fake = state(false);
  const g = await boot(fake);
  t.after(g.close);
  await g.home();
  const sse = events(g.port, g.key);
  await new Promise((r) => setTimeout(r, 2500));
  const { patch, write } = await pinAcrossAnOpen(g, fake);
  let failing = true;
  fake.threadReadStatus = (id) => (id === LEARN && failing ? 503 : undefined);
  const reads = () => g.upstream.threadReads.filter((id: string) => id === LEARN).length;
  const before = reads();
  patch.release();
  assert.equal((await write).status, 200);
  await until(() => reads() > before); // the re-read was tried, and failed
  await new Promise((r) => setTimeout(r, 1500));
  assert.ok(reads() >= before + 2, `retried: ${reads() - before} reads`); // tried again after about 1 s
  assert.equal(starOf(await g.home(), LEARN).homePinned, true);
  const pinned = await sse.waitFor((e) => e.event === 'home' && starOf(e.data, LEARN)?.homePinned === true);
  g.thread(LEARN).labels = [WORK]; // the desktop unpins it
  failing = false; // the next try lands
  const shown = await sse.waitFor((e) => e.event === 'home' && Number(e.id) > Number(pinned.id) && starOf(e.data, LEARN)?.homePinned === false, 8000);
  assert.ok(shown);
  sse.close();
});

test('review r10: the other order: the conversation re-read lands first, the labels read is held: the pin stands until the labels land', async (t) => {
  const fake = state(false);
  const g = await boot(fake);
  t.after(g.close);
  await g.home();
  const { patch, write } = await pinAcrossAnOpen(g, fake);
  const labels = holdFirstLabelsRead(g);
  const reads = () => g.upstream.threadReads.filter((id: string) => id === LEARN).length;
  const before = reads();
  patch.release();
  assert.equal((await write).status, 200);
  await labels.held;
  await until(() => reads() > before); // the conversation is read again and lands
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(starOf(await g.home(), LEARN).homePinned, true); // the new 「首页」 id is not known yet: the pin stands
  labels.release();
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(starOf(await g.home(), LEARN).homePinned, true); // now from the labels and the thread
});

test('with no 「首页」 label nothing is pinned, and the first PUT on creates it, then labels the conversation', async (t) => {
  const g = await boot(state(false));
  t.after(g.close);
  assert.deepEqual(await g.pinned(), []);
  assert.deepEqual((await g.home()).stars.map((c: any) => [c.id, c.folded]), [[MAIN, false], [LEARN, false], [PLAIN, true]]);

  const off = await g.put(LEARN, { onHome: false }); // nothing to remove: the host changes nothing
  assert.deepEqual([off.status, off.body], [200, { conversationId: LEARN, onHome: false }]);
  assert.deepEqual([g.upstream.labelWrites.length, g.thread(LEARN).labels], [0, [WORK]]);

  const on = await g.put(LEARN, { onHome: true }); // the host creates 「首页」 in the same write
  assert.deepEqual([on.status, on.body], [200, { conversationId: LEARN, onHome: true }]); // the gateway read the new label's id
  assert.deepEqual(g.upstream.threadPatches.at(-1).body, { labelByName: { name: '首页', present: true, createIfMissing: { color: HOME_LABEL_COLOR } } });
  assert.deepEqual(g.upstream.labelWrites.map((w) => [w.via, w.body]), [['labelByName', { name: '首页', color: HOME_LABEL_COLOR }]]);
  assert.ok(g.upstream.labelWrites[0].csrf);
  const after = await g.home(); // built after the write: it knows the new label already
  assert.deepEqual([starOf(after, LEARN).homePinned, after.version > on.version!], [true, true]);
  const created = g.upstream.state.labels!.find((l) => l.name === '首页');
  assert.deepEqual(g.thread(LEARN).labels, [WORK, created.id]);
  assert.deepEqual(await g.pinned(), [LEARN]);

  await g.put(PLAIN, { onHome: true }); // the second one reuses it
  assert.equal(g.upstream.labelWrites.length, 1);
  assert.deepEqual(g.thread(PLAIN).labels, [WORK, created.id]);
  assert.deepEqual(await g.pinned(), [LEARN, PLAIN].sort());
  assert.equal(starOf(await g.home(), PLAIN).folded, false);
});

test('a 「首页」 label the owner made on the web since the last poll is used, not duplicated', async (t) => {
  const g = await boot(state(false));
  t.after(g.close);
  g.upstream.state.labels!.push(label('lbl_demo_web', '首页'));
  const on = await g.put(TAGGED, { onHome: true });
  assert.deepEqual(on.body, { conversationId: TAGGED, onHome: true });
  assert.equal(g.upstream.labelWrites.length, 0);
  assert.deepEqual(g.thread(TAGGED).labels, ['lbl_demo_web']);
  assert.deepEqual(await g.pinned(), [TAGGED]);
});
