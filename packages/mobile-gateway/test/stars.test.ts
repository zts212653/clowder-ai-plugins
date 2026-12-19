// Home reads the host's shared home data (protocol v1, "Home"; cat-cafe F124 data contract v1): the
// ranked stars and what waits for the owner, passed through in the host's order with what the gateway
// knows live, Not now forwarded to the host, and a host without the data never breaks home.
// All data is made up: the repository is public.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createMobileGatewayPlugin } from '../src/index.ts';
import { DeviceRegistry } from '../src/pairing/devices.ts';
import { hostSampleAt, hostStar, SNOOZE_MS, startFakeUpstream, type FakeState } from './fake-upstream.ts';
import { assertSameShape, fixture, HOME_STAR_OPTIONAL_FIELDS, memoryStorage } from './helpers.ts';
import { call, events, until } from './https-client.ts';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const now = Date.now();
const HOME = 'lbl_demo_home';
const MAIN = 'thread_demo_star_main'; // rank 1: the host names its lead cat and its owner time
const LEARN = 'thread_demo_star_learn'; // rank 2: no name and no lead cat from the host yet
const ROW12 = 'thread_demo_star_row12';
const PIN13 = 'thread_demo_star_pin13'; // past the first 12 but pinned to home
const FOLD14 = 'thread_demo_star_fold14';
const KID = 'thread_demo_star_kid'; // opened from MAIN, running
const OTHER = 'thread_demo_other'; // not a star, but a cat waits for the owner there
const SYSTEM = 'thread_demo_system';

let seq = 0;
function msg(threadId: string, kind: 'owner' | string, at: number, extra: Record<string, unknown> = {}) {
  const id = `${String(at).padStart(16, '0')}-${String(++seq).padStart(6, '0')}-0000demo`;
  return kind === 'owner'
    ? { id, timestamp: at, content: `示例：主人第 ${seq} 句`, type: 'user', from: { kind: 'user', userId: 'default-user' }, catId: null, ...extra }
    : { id, timestamp: at, content: `示例：猫第 ${seq} 句`, type: 'assistant', from: { kind: 'agent', catId: kind }, catId: kind, threadId, ...extra };
}

const waitingItem = (id: string, kind: string, threadId: string, catId: string | null, at: number) => ({
  id,
  kind,
  threadId,
  messageId: `msg_${id}`,
  catId,
  line: `示例：${id} 第一行`,
  text: `示例：${id} 第一行\n后面的话`,
  at,
});

function constellation() {
  return {
    v: 1,
    generatedAt: now - 30_000,
    allCount: 36,
    stars: [
      hostStar(MAIN, 1, {
        name: '家里的大事',
        leadCatId: 'codex61-sol',
        ownerLastAt: now - 30 * MIN,
        lastActiveAt: now - 60 * MIN, // older than what the gateway saw itself
        waiting: { count: 1, oldestAt: now - 20 * MIN },
        why: [{ kind: 'visits', days14: 11, days60: 30 }, { kind: 'comet', tail: 3 }, { kind: 'waiting' }],
        status: { text: '示例：三包都已开工', asOf: now - 40 * MIN, writtenAt: now - 39 * MIN },
        kids: [
          { threadId: KID, title: '示例：子线', lastActiveAt: now - 3 * MIN, running: false, waiting: false },
          { threadId: 'thread_demo_kid_quiet', title: '', lastActiveAt: now - 9 * MIN, running: false, waiting: true },
        ],
      }),
      hostStar(LEARN, 2, { name: '', ownerLastAt: now - 5 * MIN, lastActiveAt: now + 1000, why: [{ kind: 'rhythm', everyDays: 7, due: true }] }),
      hostStar(SYSTEM, 3, { name: '系统', ownerLastAt: now }), // the gateway does not list it
      hostStar('thread_demo_deleted', 4, { name: '删掉的', ownerLastAt: now }),
      hostStar(ROW12, 12, { name: '第十二' }),
      hostStar(PIN13, 13, { name: '第十三', why: [{ kind: 'pinned' }] }),
      hostStar(FOLD14, 14, { name: '第十四' }),
    ],
    waiting: [
      { ...waitingItem('wait_demo_main', 'mention', MAIN, 'codex61-sol', now - 20 * MIN), after: { messages: 4, lastAt: now - 3 * MIN } },
      waitingItem('wait_demo_other', 'approval', OTHER, null, now - 15 * MIN),
      waitingItem('wait_demo_gone', 'mention', 'thread_demo_unknown', 'opus55', now - 10 * MIN),
      waitingItem('wait_demo_learn', 'mention', LEARN, 'opus55', now - 8 * MIN),
    ],
    // Left waiting for a week: the host's order is newest first here, not by time.
    stale: [
      { ...waitingItem('stale_demo_other', 'approval', OTHER, null, now - 8 * DAY), staleSince: now - DAY, after: { messages: 0, lastAt: null } },
      { ...waitingItem('stale_demo_main', 'mention', MAIN, 'codex61-sol', now - 10 * DAY), staleSince: now - 3 * DAY },
    ],
  };
}

function state(withData = true): FakeState {
  const t = (id: string, title: string, extra: Record<string, unknown> = {}) => ({ id, title, lastActiveAt: now - 50 * MIN, participants: ['opus55'], ...extra });
  return {
    cats: [
      { id: 'opus55', nickname: '宪宪', variantLabel: 'Opus 5.5', mentionPatterns: ['@示例宪宪', '@opus55'], roster: { available: true } },
      { id: 'gemini-neon', nickname: '奶盖', variantLabel: 'Gemini 4 Neon', mentionPatterns: ['@示例奶盖'], roster: { available: false } },
      { id: 'codex61-sol', nickname: '小太阳', variantLabel: 'GPT-6.1 Sol', mentionPatterns: ['@示例小太阳'], roster: null },
    ],
    labels: [{ id: HOME, name: '首页', color: '#E8A33D', sortOrder: 0, createdBy: 'default-user', createdAt: now - 90 * 86_400_000 }],
    threads: [
      t(MAIN, '「总」示例：家里的大事', { lastActiveAt: now - 2 * MIN }),
      t(LEARN, '示例：学习', { participants: ['gemini-neon'] }),
      t(ROW12, '示例：第十二'),
      t(PIN13, '示例：第十三', { labels: [HOME] }),
      t(FOLD14, '示例：第十四'),
      t(KID, '示例：子线', { parentThreadId: MAIN }),
      t(OTHER, '示例：别的线'),
      t(SYSTEM, 'system', { systemKind: 'x' }),
    ],
    messages: new Map<string, any[]>([
      [MAIN, [msg(MAIN, 'owner', now - 4 * MIN), msg(MAIN, 'opus55', now - 3 * MIN)]],
      [OTHER, [msg(OTHER, 'owner', now - 6 * MIN)]],
    ]),
    executions: [{ executionId: 'exec_demo_kid', turnInvocationId: 'inv_demo_kid', threadId: KID, catId: 'opus55', startedAt: now - MIN, cancelability: { state: 'cancelable' } }],
    groups: [],
    constellation: withData ? constellation() : null,
    cancel: () => ({ status: 200, body: {} }),
  };
}

async function boot(fake: FakeState) {
  const upstream = await startFakeUpstream(fake);
  const dataPath = await mkdtemp(join(tmpdir(), 'mg-stars-'));
  const storage = memoryStorage();
  const logs: Array<{ level: string; message: string }> = [];
  const host = { dataPath, storage, config: { get: async () => undefined }, log: (level: string, message: string) => void logs.push({ level, message }) };
  const definition = createMobileGatewayPlugin({ upstreamBase: upstream.url, webBase: upstream.url, bindHost: '127.0.0.1', listenPort: 0 }).create();
  const settings = definition.settings(host);
  const activation = await definition.start(host);
  const rows = (await settings.actions['mobile.devices']!({})) as any;
  const port = Number(/:(\d+)$|端口 (\d+)/.exec(rows.data.rows[0].detail)!.slice(1).find(Boolean));
  const { code } = await new DeviceRegistry(storage).createPairCode();
  const key = (await call(port, 'POST', '/v1/pair', { body: { code, deviceName: '示例 iPhone', platform: 'ios' } })).body.deviceKey as string;
  assert.ok(key);
  return {
    upstream,
    port,
    key,
    logs,
    home: async () => (await call(port, 'GET', '/v1/home', { key })).body,
    snooze: (body: unknown) => call(port, 'POST', '/v1/waiting/snooze', { key, body }),
    dismiss: (body: unknown) => call(port, 'POST', '/v1/stale/dismiss', { key, body }),
    /** Something waits for the owner now: the host announces it on the thread's room. */
    mention: (threadId: string) => upstream.io.to(`thread:${threadId}`).emit('thread_message_appended', { threadId, mentionsUser: true }),
    async close() {
      await activation.stop();
      await upstream.close();
      await rm(dataPath, { recursive: true, force: true });
    },
  };
}

const byId = (list: any[], id: string) => list.find((c: any) => c.id === id);

test('home passes the host stars and waiting items through, with what the gateway knows live', async (t) => {
  const g = await boot(state());
  t.after(g.close);

  await t.test('stars: host order, unlisted threads skipped, the fold after 12 rows unless pinned, host fields mapped', async () => {
    const home = await g.home();
    assert.deepEqual(g.upstream.constellationReads[0], '?limit=24');
    assert.deepEqual(home.stars.map((c: any) => [c.id, c.rank, c.name, c.folded, c.homePinned]), [
      [MAIN, 1, '家里的大事', false, false],
      [LEARN, 2, '示例：学习', false, false], // no name from the host yet: the title stands in
      [ROW12, 12, '第十二', false, false],
      [PIN13, 13, '第十三', false, true],
      [FOLD14, 14, '第十四', true, false],
    ]);
    assert.deepEqual([home.starsAsOf, home.allCount], [now - 30_000, 36]);
    const main = home.stars[0];
    assert.equal(main.title, '「总」示例：家里的大事');
    assert.deepEqual([main.cat.id, main.cat.name, main.lastHumanAt], ['codex61-sol', '小太阳', now - 30 * MIN]); // the host's lead cat and owner time
    assert.deepEqual([main.note, main.waiting, main.needsYou, main.running], [{ text: '示例：三包都已开工', asOf: now - 40 * MIN }, { count: 1, oldestAt: now - 20 * MIN }, 1, 1]);
    assert.equal(main.lastActiveAt, now - 2 * MIN); // the gateway's own view is newer than the host's
    assert.deepEqual(main.why, [{ kind: 'visits', days14: 11, days60: 30 }, { kind: 'waiting' }]);
    assert.deepEqual(main.kids, [
      { id: KID, title: '示例：子线', lastActiveAt: now - 3 * MIN, running: true, waiting: false }, // running: the gateway sees its run
      { id: 'thread_demo_kid_quiet', title: '未命名对话', lastActiveAt: now - 9 * MIN, running: false, waiting: true },
    ]);
    const learn = home.stars[1];
    assert.deepEqual([learn.cat.id, learn.lastActiveAt, learn.needsYou, learn.waiting], ['gemini-neon', now + 1000, 1, null]); // no lead cat from the host: the gateway's
    assert.deepEqual(home.composeTarget, { conversationId: LEARN, name: '示例：学习' }); // the listed star the owner spoke in last; the app words the button
  });

  await t.test('waiting: host order, named like home names the conversation, counted on every conversation', async () => {
    const home = await g.home();
    assert.deepEqual(
      home.waiting.map((w: any) => [w.id, w.kind, w.conversationId, w.conversationName, w.cat?.name ?? null, w.messageId]),
      [
        ['wait_demo_main', 'mention', MAIN, '家里的大事', '小太阳', 'msg_wait_demo_main'],
        ['wait_demo_other', 'approval', OTHER, '示例：别的线', null, 'msg_wait_demo_other'],
        ['wait_demo_gone', 'mention', 'thread_demo_unknown', '未命名对话', '宪宪', 'msg_wait_demo_gone'],
        ['wait_demo_learn', 'mention', LEARN, '示例：学习', '宪宪', 'msg_wait_demo_learn'],
      ],
    );
    assert.deepEqual([home.waiting[0].line, home.waiting[0].text, home.waiting[0].at], ['示例：wait_demo_main 第一行', '示例：wait_demo_main 第一行\n后面的话', now - 20 * MIN]);
    // How much the conversation moved since the @, as the host gave it; left out when it gave none.
    assert.deepEqual([home.waiting[0].after, Object.hasOwn(home.waiting[1], 'after')], [{ messages: 4, lastAt: now - 3 * MIN }, false]);
    // 「问问」 writes the @ that reaches the asking cat now; a cat the host marks unavailable has none.
    assert.deepEqual(home.waiting.map((w: any) => w.cat && [w.cat.id, w.cat.handle]), [
      ['codex61-sol', '@示例小太阳'],
      null,
      ['opus55', '@示例宪宪'],
      ['opus55', '@示例宪宪'],
    ]);
    assert.ok(!Object.hasOwn(home.stars[0].cat, 'handle')); // only waiting and stale items carry it
    // LEARN: the gateway saw no word from the owner there, the host's star says he spoke five minutes ago.
    assert.deepEqual(home.talking.map((s: any) => [s.id, s.needsYou]), [[MAIN, 1], [LEARN, 1], [OTHER, 1]]);
    const all = (await call(g.port, 'GET', '/v1/conversations?scope=all', { key: g.key })).body.conversations;
    assert.deepEqual([byId(all, OTHER).needsYou, byId(all, ROW12).needsYou, byId(all, KID).needsYou], [1, 0, 0]);
  });

  await t.test('rooms: the home rows are watched and their final messages pushed; a folded star is not', async () => {
    await until(async () => (await g.upstream.roomSize(`thread:${ROW12}`)) > 0 && (await g.upstream.roomSize(`thread:${PIN13}`)) > 0);
    assert.equal(await g.upstream.roomSize(`thread:${FOLD14}`), 0);
    const sse = events(g.port, g.key);
    await new Promise((r) => setTimeout(r, 50));
    g.upstream.state.messages.set(ROW12, [msg(ROW12, 'opus55', Date.now(), { content: '示例：第十二行的新回话' })]);
    g.upstream.io.to(`thread:${ROW12}`).emit('agent_message', { type: 'done', catId: 'opus55', threadId: ROW12, isFinal: true });
    const pushed = await sse.waitFor((e) => e.event === 'message' && e.data.conversationId === ROW12);
    assert.equal(pushed.data.message.text, '示例：第十二行的新回话');
    sse.close();
  });

  await t.test('an @-mention of the owner makes the gateway read the host again within about a second', async () => {
    const reads = g.upstream.constellationReads.length;
    g.upstream.state.constellation.waiting.push(waitingItem('wait_demo_new', 'mention', ROW12, 'opus55', Date.now()));
    const sse = events(g.port, g.key);
    await new Promise((r) => setTimeout(r, 50));
    g.mention(ROW12);
    await until(() => g.upstream.constellationReads.length > reads, 1500);
    const shown = await sse.waitFor((e) => e.event === 'home' && e.data.waiting.some((w: any) => w.id === 'wait_demo_new'));
    assert.equal(byId(shown.data.stars, ROW12).needsYou, 1);
    sse.close();
  });

  await t.test('Not now: forwarded to the host, gone from home at once (before the host is read again), then read again', async () => {
    const sse = events(g.port, g.key);
    await new Promise((r) => setTimeout(r, 50));
    g.upstream.state.constellationStatus = 500; // the re-read fails: only the gateway's own drop can hide them
    const reads = g.upstream.constellationReads.length;
    const builtBefore = (await g.home()).version;
    const res = await g.snooze({ ids: ['wait_demo_main', 'wait_demo_other'] });
    const before = Math.max(0, ...sse.list().map((e) => Number(e.id)));
    assert.equal(res.status, 200);
    assert.ok(Number.isSafeInteger(res.body.version) && res.body.version > builtBefore, `${res.body.version} > ${builtBefore}`);
    assert.equal(res.body.run, (await g.home()).run); // the same run as the homes around it
    assert.ok(Math.abs(res.body.snoozedUntil - (Date.now() + SNOOZE_MS)) < 10_000);
    // The host's local-write guard: owner session, CSRF, and the local Hub's (loopback) Origin.
    const forwarded = g.upstream.snoozes.at(-1);
    assert.deepEqual([forwarded.body, forwarded.status, forwarded.origin], [{ ids: ['wait_demo_main', 'wait_demo_other'] }, 200, new URL(g.upstream.url).origin]);
    assert.ok(forwarded.csrf);
    const home = await g.home();
    assert.deepEqual(home.waiting.map((w: any) => w.id), ['wait_demo_gone', 'wait_demo_learn', 'wait_demo_new']);
    assert.deepEqual([home.stars[0].needsYou, home.stars[0].waiting], [0, null]);
    assert.ok(home.version > res.body.version); // a home built after the write shows it and is newer
    const next = await sse.waitFor((e) => e.event === 'home' && Number(e.id) > before);
    assert.ok(!next.data.waiting.some((w: any) => w.id === 'wait_demo_main' || w.id === 'wait_demo_other'));
    assert.ok(next.data.version > res.body.version); // built after the write
    await until(() => g.upstream.constellationReads.length > reads);
    assert.deepEqual((await g.home()).starsAsOf, now - 30_000); // the failed re-read kept the copy
    delete g.upstream.state.constellationStatus;
    sse.close();
  });

  await t.test('Not now: bad bodies are 400 and nothing is forwarded; duplicates are merged; host failures map to upstream_error', async () => {
    const forwarded = g.upstream.snoozes.length;
    const tooMany = Array.from({ length: 201 }, (_, i) => `wait_demo_${i}`); // the host takes 200 per call; the phone batches
    const bad = [{}, { ids: [] }, { ids: 'wait_demo_learn' }, { ids: [''] }, { ids: ['  '] }, { ids: [7] }, { ids: [null] }, { ids: ['x'.repeat(601)] }, { ids: tooMany }];
    for (const body of bad) {
      const res = await g.snooze(body);
      assert.deepEqual([res.status, res.body.code], [400, 'bad_request'], JSON.stringify(body).slice(0, 80));
    }
    assert.equal(g.upstream.snoozes.length, forwarded);
    const merged = await g.snooze({ ids: ['wait_demo_d1', 'wait_demo_d1', 'wait_demo_d2', 'x'.repeat(600)] });
    assert.equal(merged.status, 200);
    assert.deepEqual(g.upstream.snoozes.at(-1).body.ids, ['wait_demo_d1', 'wait_demo_d2', 'x'.repeat(600)]);
    const repeated = await g.snooze({ ids: [...tooMany.slice(0, 200), tooMany[0]] }); // 201 entries, 200 ids: a repeat counts once
    assert.deepEqual([repeated.status, g.upstream.snoozes.at(-1).body.ids.length], [200, 200]);
    for (const status of [500, 404]) {
      g.upstream.state.snoozeStatus = status;
      const res = await g.snooze({ ids: ['wait_demo_learn'] });
      assert.deepEqual([res.status, res.body.code], [502, 'upstream_error'], String(status));
    }
    delete g.upstream.state.snoozeStatus;
    assert.ok((await g.home()).waiting.some((w: any) => w.id === 'wait_demo_learn')); // a refused Not now changes nothing
    const anonymous = await call(g.port, 'POST', '/v1/waiting/snooze', { body: { ids: ['wait_demo_learn'] } });
    assert.deepEqual([anonymous.status, anonymous.body.code], [401, 'device_unknown']);
  });

  await t.test('Not now passes up to 200 ids of up to 600 characters through in exactly one host call', async () => {
    const many = Array.from({ length: 200 }, (_, i) => `wait_demo_many_${String(i).padStart(3, '0')}_`.padEnd(600, 'x'));
    const ours = async () => (await g.home()).waiting.map((w: any) => w.id).filter((id: string) => id.startsWith('wait_demo_many_'));
    g.upstream.state.constellation.waiting.push(...many.map((id, i) => waitingItem(id, 'mention', ROW12, 'opus55', now - 60 * MIN + i)));
    g.mention(ROW12);
    await until(async () => (await ours()).length === 200);
    assert.ok(JSON.stringify({ ids: many }).length > 120_000); // about 121 KB: well under the 512 KiB body limit
    const calls = g.upstream.snoozes.length;
    const ok = await g.snooze({ ids: many });
    assert.equal(ok.status, 200);
    assert.ok(ok.body.snoozedUntil > Date.now());
    assert.deepEqual(g.upstream.snoozes.slice(calls).map((x) => x.body.ids), [many]);
    assert.deepEqual(await ours(), []);
  });

  await t.test('every home has a version: a home published after a read is newer, and an unchanged home is not published again', async () => {
    const sse = events(g.port, g.key);
    await new Promise((r) => setTimeout(r, 50));
    const read = await g.home();
    assert.ok(Number.isSafeInteger(read.version));
    g.upstream.state.constellation.waiting.push(waitingItem('wait_demo_version', 'mention', ROW12, 'opus55', Date.now()));
    g.mention(ROW12);
    const pushed = await sse.waitFor((e) => e.event === 'home' && e.data.waiting.some((w: any) => w.id === 'wait_demo_version'));
    assert.ok(pushed.data.version > read.version, `${pushed.data.version} > ${read.version}`);
    // The host answers the same again: a new build (and a new version), but nothing to publish.
    const published = () => sse.list().filter((e) => e.event === 'home').length;
    const before = published();
    const reads = g.upstream.constellationReads.length;
    g.mention(ROW12);
    await until(() => g.upstream.constellationReads.length > reads);
    await new Promise((r) => setTimeout(r, 2600)); // past the home coalescer's debounce and interval
    assert.equal(published(), before);
    assert.ok((await g.home()).version > pushed.data.version);
    sse.close();
  });

  await t.test('stale: the host\'s order, named like waiting items, with staleSince; not counted as waiting', async () => {
    const home = await g.home();
    assert.deepEqual(
      home.stale.map((w: any) => [w.id, w.kind, w.conversationId, w.conversationName, w.cat?.name ?? null, w.messageId, w.at, w.staleSince]),
      [
        ['stale_demo_other', 'approval', OTHER, '示例：别的线', null, 'msg_stale_demo_other', now - 8 * DAY, now - DAY],
        ['stale_demo_main', 'mention', MAIN, '家里的大事', '小太阳', 'msg_stale_demo_main', now - 10 * DAY, now - 3 * DAY],
      ],
    );
    assert.ok(!home.waiting.some((w: any) => w.id.startsWith('stale_demo_')));
    assert.equal(byId(home.talking, OTHER).needsYou, 0); // 「忽略」 or 「问问」, but nothing a cat waits on now
    assert.deepEqual(home.stale.map((w: any) => w.cat?.handle ?? null), [null, '@示例小太阳']);
    assert.deepEqual(home.stale.map((w: any) => w.after ?? 'none'), [{ messages: 0, lastAt: null }, 'none']);
  });

  await t.test('忽略: bad bodies are 400 and nothing is forwarded', async () => {
    const forwarded = g.upstream.dismissals.length;
    const ids = (n: number) => Array.from({ length: n }, (_, i) => `stale_demo_${i}`);
    const bad = [
      {},
      { ids: [] },
      { ids: ids(201) },
      { ids: ['x'.repeat(601)] },
      { ids: [''] },
      { ids: [7] },
      { ids: 'stale_demo_main' },
      { ids: ['stale_demo_main'], reason: 'x'.repeat(501) },
      { ids: ['stale_demo_main'], reason: 7 },
      { ids: ['stale_demo_main'], reason: null },
    ];
    for (const body of bad) {
      const res = await g.dismiss(body);
      assert.deepEqual([res.status, res.body.code], [400, 'bad_request'], JSON.stringify(body).slice(0, 80));
    }
    assert.equal(g.upstream.dismissals.length, forwarded);
    const anonymous = await call(g.port, 'POST', '/v1/stale/dismiss', { body: { ids: ['stale_demo_main'] } });
    assert.deepEqual([anonymous.status, anonymous.body.code], [401, 'device_unknown']);
  });

  await t.test('忽略: the host errors map like Not now, and nothing leaves home', async () => {
    g.upstream.state.dismissStatus = 503;
    const res = await g.dismiss({ ids: ['stale_demo_main'] });
    assert.deepEqual([res.status, res.body.code], [502, 'upstream_error']);
    delete g.upstream.state.dismissStatus;
    assert.ok((await g.home()).stale.some((w: any) => w.id === 'stale_demo_main'));
  });

  await t.test('忽略: forwarded in one call with session, CSRF and the local Origin; answered with run and version; home drops them', async () => {
    const sse = events(g.port, g.key);
    await new Promise((r) => setTimeout(r, 50));
    const builtBefore = await g.home();
    const forwarded = g.upstream.dismissals.length;
    const res = await g.dismiss({ ids: ['stale_demo_main', 'stale_demo_main', 'x'.repeat(600)], reason: '  示例：这件已经在别处办了  ' });
    assert.equal(res.status, 200);
    assert.deepEqual(Object.keys(res.body).sort(), ['dismissed', 'run', 'version']);
    assert.deepEqual(res.body.dismissed, ['stale_demo_main']); // what left the list; the long id was not on it
    assert.ok(res.body.run === builtBefore.run && res.body.version > builtBefore.version);
    const sent = g.upstream.dismissals.slice(forwarded);
    assert.equal(sent.length, 1);
    assert.deepEqual([sent[0].body, sent[0].status, sent[0].origin], [{ ids: ['stale_demo_main', 'x'.repeat(600)], reason: '示例：这件已经在别处办了' }, 200, new URL(g.upstream.url).origin]);
    assert.ok(sent[0].csrf);
    const after = await g.home(); // built after the write: without it, and newer
    assert.deepEqual([after.stale.map((w: any) => w.id), after.version > res.body.version], [['stale_demo_other'], true]);
    const event = await sse.waitFor((e) => e.event === 'home' && !e.data.stale.some((w: any) => w.id === 'stale_demo_main'));
    assert.ok(event.data.version > res.body.version);
    // A reason of only spaces is left out.
    await g.dismiss({ ids: ['stale_demo_other'], reason: '   ' });
    assert.deepEqual(g.upstream.dismissals.at(-1).body, { ids: ['stale_demo_other'] });
    await until(async () => (await g.home()).stale.length === 0);
    sse.close();
  });

  await t.test('忽略: what the host closed along with it leaves home at once too; ids it did not know are ignored', async () => {
    const stale = g.upstream.state.constellation.stale;
    stale.push(
      { ...waitingItem('stale_demo_older', 'mention', OTHER, 'opus55', now - 12 * DAY), staleSince: now - 5 * DAY },
      { ...waitingItem('stale_demo_newer', 'mention', OTHER, 'opus55', now - 9 * DAY), staleSince: now - 2 * DAY },
      { ...waitingItem('stale_demo_kept', 'approval', ROW12, null, now - 8 * DAY), staleSince: now - DAY },
    );
    g.mention(ROW12);
    await until(async () => (await g.home()).stale.length === 3);
    // The host closes the conversation's open @ and the older @s in it together.
    g.upstream.state.dismissAlso = (ids) => (ids.includes('stale_demo_newer') ? ['stale_demo_older'] : []);
    g.upstream.state.constellationStatus = 500; // no re-read can help: only the gateway's own drop hides them
    const res = await g.dismiss({ ids: ['stale_demo_newer', 'stale_demo_unknown'] });
    assert.deepEqual([res.status, [...res.body.dismissed].sort()], [200, ['stale_demo_newer', 'stale_demo_older']]);
    const next = await g.home(); // the very next home
    assert.deepEqual([next.stale.map((w: any) => w.id), next.version > res.body.version], [['stale_demo_kept'], true]);
    delete g.upstream.state.constellationStatus;
    delete g.upstream.state.dismissAlso;
  });

  await t.test('忽略: a host answering 200 without a list of ids: the sent ids are what left', async () => {
    g.upstream.state.dismissAnswer = { ok: true };
    const res = await g.dismiss({ ids: ['stale_demo_kept', 'stale_demo_kept'] });
    assert.deepEqual([res.status, res.body.dismissed], [200, ['stale_demo_kept']]);
    assert.deepEqual((await g.home()).stale, []);
    delete g.upstream.state.dismissAnswer;
  });

  await t.test('order by activity: a newer message moves a star up, a cat starting moves it to the running group; each publishes', async () => {
    const sse = events(g.port, g.key);
    await new Promise((r) => setTimeout(r, 50));
    const order = (home: any) => home.stars.map((c: any) => c.id);
    const before = order(await g.home());
    assert.ok(before.indexOf(ROW12) < before.indexOf(PIN13), JSON.stringify(before)); // ROW12 spoke more recently (the rooms test)
    g.upstream.state.messages.set(PIN13, [msg(PIN13, 'opus55', Date.now(), { content: '示例：第十三行的新回话' })]);
    g.upstream.io.to(`thread:${PIN13}`).emit('agent_message', { type: 'done', catId: 'opus55', threadId: PIN13, isFinal: true });
    const newer = await sse.waitFor((e) => e.event === 'home' && order(e.data).indexOf(PIN13) < order(e.data).indexOf(ROW12));
    assert.equal(order(newer.data).at(-1), FOLD14); // the folded one stays after the rows
    // A cat starts on ROW12: it joins the running group, above every row with no cat at work.
    g.upstream.io.to(`thread:${ROW12}`).emit('spawn_started', { threadId: ROW12, targetCats: ['opus55'], invocationId: 'exec_demo_row12' });
    const running = await sse.waitFor((e) => e.event === 'home' && Number(e.id) > Number(newer.id) && order(e.data).indexOf(ROW12) <= 1);
    assert.deepEqual(order(running.data).slice(0, 2).sort(), [MAIN, ROW12].sort()); // both have a cat at work
    assert.equal(byId(running.data.stars, ROW12).status.kind, 'thinking');
    g.upstream.io.to(`thread:${ROW12}`).emit('agent_message', { type: 'done', catId: 'opus55', threadId: ROW12, isFinal: true });
    sse.close();
  });

  await t.test('忽略 works on waiting items too: they and the older @s the host closes with them leave home, with their star\'s waiting mark', async () => {
    const constellation = g.upstream.state.constellation;
    constellation.waiting.push(
      waitingItem('wait_demo_pin_old', 'mention', PIN13, 'opus55', now - 30 * MIN),
      waitingItem('wait_demo_pin_new', 'mention', PIN13, 'opus55', now - 5 * MIN),
    );
    const pin = constellation.stars.find((s: any) => s.threadId === PIN13);
    pin.waiting = { count: 2, oldestAt: now - 30 * MIN };
    pin.why = [...pin.why, { kind: 'waiting' }];
    g.mention(ROW12);
    await until(async () => byId((await g.home()).stars, PIN13).needsYou === 2);
    g.upstream.state.dismissAlso = (ids) => (ids.includes('wait_demo_pin_new') ? ['wait_demo_pin_old'] : []);
    g.upstream.state.constellationStatus = 500; // only the gateway's own drop can hide them
    const res = await g.dismiss({ ids: ['wait_demo_pin_new'] });
    assert.deepEqual([res.status, [...res.body.dismissed].sort()], [200, ['wait_demo_pin_new', 'wait_demo_pin_old']]);
    const next = await g.home();
    const star = byId(next.stars, PIN13);
    assert.deepEqual(
      [next.waiting.filter((w: any) => w.conversationId === PIN13).length, star.needsYou, star.waiting, star.why.some((w: any) => w.kind === 'waiting')],
      [0, 0, null, false],
    );
    assert.ok(next.version > res.body.version);
    delete g.upstream.state.constellationStatus;
    delete g.upstream.state.dismissAlso;
  });
});

const homeDataLines = (logs: Array<{ level: string; message: string }>) => logs.filter((l) => l.message.includes('home data'));

test('a host without home data (404) leaves home empty but working, logs once per change, and the last good copy stays', async (t) => {
  const g = await boot(state(false));
  t.after(g.close);
  const lines = () => homeDataLines(g.logs);
  const home = await g.home();
  assert.deepEqual([home.stars, home.starsAsOf, home.waiting, home.allCount, home.composeTarget], [[], null, [], 0, null]);
  assert.deepEqual(home.talking.map((s: any) => [s.id, s.needsYou]), [[MAIN, 0], [OTHER, 0]]);
  assert.equal(lines().length, 1);
  assert.match(lines()[0]!.message, /404/);

  await until(async () => (await g.upstream.roomSize(`thread:${MAIN}`)) > 0);
  const readAgain = async () => {
    const reads = g.upstream.constellationReads.length;
    g.mention(MAIN);
    await until(() => g.upstream.constellationReads.length > reads);
    await new Promise((r) => setTimeout(r, 50));
  };
  await readAgain();
  assert.equal(lines().length, 1); // still the same state: not logged again

  g.upstream.state.constellation = constellation();
  const sse = events(g.port, g.key);
  await new Promise((r) => setTimeout(r, 50));
  await readAgain();
  const shown = await sse.waitFor((e) => e.event === 'home' && e.data.starsAsOf !== null);
  assert.equal(shown.data.stars[0].id, MAIN);
  sse.close();

  assert.equal(lines().length, 2); // back
  g.upstream.state.constellationStatus = 500;
  await readAgain();
  await readAgain();
  assert.deepEqual(lines().slice(2).map((l) => l.level), ['warn']); // one more line for the new state, however often it fails
  const kept = await g.home();
  assert.deepEqual([kept.starsAsOf, kept.stars.length, kept.waiting.length], [now - 30_000, 5, 4]);
});

test('the host\'s 503 HOME_CONSTELLATION_NOT_READY leaves home in the not-ready state, quietly', async (t) => {
  const fake = state();
  fake.constellationStatus = 503; // the host has the route but its reader is not wired yet
  const g = await boot(fake);
  t.after(g.close);
  const home = await g.home();
  assert.deepEqual([home.stars, home.starsAsOf, home.waiting, home.allCount, home.composeTarget], [[], null, [], 0, null]);
  assert.equal(home.talking.length, 2);
  await until(async () => (await g.upstream.roomSize(`thread:${MAIN}`)) > 0);
  const reads = g.upstream.constellationReads.length;
  g.mention(MAIN);
  await until(() => g.upstream.constellationReads.length > reads);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(homeDataLines(g.logs).map((l) => [l.level, /not ready/.test(l.message)]), [['info', true]]);
  assert.equal((await g.home()).starsAsOf, null);
});

test('the host\'s own contract sample comes through whole, in the protocol shape', async (t) => {
  // Generated a minute ago, whatever day the test runs: the sample's own date falls out of the activity window.
  const sample = hostSampleAt(Date.now() - 60_000);
  const stars: any[] = sample.stars;
  const threads = [
    ...stars.map((s) => ({ id: s.threadId, title: `示例标题 ${s.rank}`, lastActiveAt: s.lastActiveAt, participants: ['opus55'], ...(s.pinned ? { labels: [HOME] } : {}) })),
    ...stars.flatMap((s) => s.kids.map((k: any) => ({ id: k.threadId, title: k.title, parentThreadId: s.threadId, lastActiveAt: k.lastActiveAt, participants: ['opus55'] }))),
  ];
  const spoke = 'fixture-thread-2'; // a cat replied there last: 刚回
  const reply = { ...msg(spoke, 'gemini-neon', sample.generatedAt - 1000), threadId: spoke };
  const g = await boot({ ...state(), threads, messages: new Map([[spoke, [reply]]]), executions: [], constellation: sample });
  t.after(g.close);
  const home = await g.home();
  // All of them, by activity: no cat runs in the sample, so the most recently active first (a cat just replied in
  // thread 2); the folded one after the rows. Each keeps its rank (the score order) and name.
  const ids = [2, 1, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 14, 13].map((n) => `fixture-thread-${n}`);
  assert.deepEqual(home.stars.map((c: any) => c.id), ids);
  assert.deepEqual(
    home.stars.map((c: any) => [c.id, c.rank, c.name]),
    ids.map((id) => stars.find((s) => s.threadId === id)).map((s) => [s.threadId, s.rank, s.name]),
  );
  assert.deepEqual(home.stars.filter((c: any) => c.folded).map((c: any) => c.id), ['fixture-thread-13']); // 14 is pinned
  assert.deepEqual([home.starsAsOf, home.allCount], [sample.generatedAt, sample.allCount]);
  assert.deepEqual(new Set(home.stars.flatMap((c: any) => c.why.map((w: any) => w.kind))), new Set(['visits', 'rhythm', 'galaxy', 'waiting', 'pinned']));
  const pinned = home.stars.find((c: any) => c.id === 'fixture-thread-14');
  assert.deepEqual([pinned.homePinned, pinned.note, pinned.lastHumanAt, pinned.cat?.id], [true, null, null, 'opus55']); // no lead cat from the host: the gateway's
  assert.deepEqual(home.waiting.map((w: any) => [w.kind, w.conversationName]), [['mention', '一起画张旅行地图'], ['approval', '厨房那盏小灯']]);
  assert.deepEqual(home.composeTarget, { conversationId: 'fixture-thread-2', name: '厨房那盏小灯' });
  // The gateway's own status phrases carry a stable key for the phone's language; the Chinese line stays.
  const statusOf = (id: string) => home.stars.find((c: any) => c.id === id).status;
  assert.deepEqual([statusOf(spoke).key, statusOf(spoke).text], ['replied', '刚回']);
  assert.deepEqual([statusOf('fixture-thread-5').key, statusOf('fixture-thread-5').text], ['idle', '安静']);
  const header = (await call(g.port, 'GET', `/v1/conversations/${spoke}`, { key: g.key })).body.conversation.status;
  assert.equal(header.key, 'replied');
  const expected = fixture('home.json');
  const optional = new Set(['executionId', 'invocationId', 'key', 'model', 'after', 'ask', 'judgement']);
  const starOptional = new Set([...optional, ...HOME_STAR_OPTIONAL_FIELDS]);
  for (const star of home.stars) {
    assertSameShape({ ...star, why: [] }, { ...expected.stars[0], why: [] }, '$.stars', starOptional);
    assert.deepEqual(star.homeFields, { nameSource: stars.find((entry) => entry.threadId === star.id).nameSource });
  }
  for (const w of home.waiting) assertSameShape(w, expected.waiting[0], '$.waiting', optional);
});

test('a busy conversation whose latest page holds no word from the owner still counts as talking when the host knows he spoke there', async (t) => {
  // The gateway reads only each thread's latest page at start; in a busy thread the owner's last word can lie
  // further back. The host's star carries when he spoke there: the corner list and its rooms follow that.
  const BUSY_KID = 'thread_demo_star_fold14_kid';
  const fake = state();
  fake.threads.push({ id: BUSY_KID, title: '示例：忙线的子线', lastActiveAt: now - 20 * MIN, participants: ['opus55'], parentThreadId: FOLD14 });
  fake.messages.set(FOLD14, Array.from({ length: 30 }, (_, i) => msg(FOLD14, 'opus55', now - 60 * MIN + i * MIN)));
  const busy = fake.constellation.stars.find((s: any) => s.threadId === FOLD14);
  busy.ownerLastAt = now - 2 * DAY;
  const g = await boot(fake);
  t.after(g.close);
  const home = await g.home();
  assert.ok(home.talking.some((s: any) => s.id === FOLD14), `talking: ${home.talking.map((s: any) => s.id).join(', ')}`);
  await until(async () => (await g.upstream.roomSize(`thread:${BUSY_KID}`)) > 0);
  const conversation = (await call(g.port, 'GET', `/v1/conversations/${FOLD14}`, { key: g.key })).body.conversation;
  assert.equal(conversation.lastHumanAt, now - 2 * DAY);

  // The host's next ranking leaves the star out (the thread is still there): what it said stays known.
  g.upstream.state.constellation = { ...constellation(), stars: constellation().stars.filter((s: any) => s.threadId !== FOLD14) };
  const reads = g.upstream.constellationReads.length;
  g.mention(MAIN);
  await until(() => g.upstream.constellationReads.length > reads);
  await until(async () => !(await g.home()).stars.some((s: any) => s.id === FOLD14));
  assert.ok((await g.home()).talking.some((s: any) => s.id === FOLD14));
  assert.ok((await g.upstream.roomSize(`thread:${BUSY_KID}`)) > 0);
});

test('a busy conversation outside the host\'s first 24 stars: its owner time comes from one read of the most stars, once per start', async (t) => {
  // Five conversations where the owner spoke a few minutes ago would fill the slots. BUSY: he spoke there five
  // minutes ago, then a cat posted 40 messages, so its latest page holds none of his; the host scores 24 other
  // threads above it (how often he comes is not when he spoke last). The one read with 200 stars gives its time.
  const RECENT = [1, 2, 3, 4, 5].map((i) => `thread_demo_recent_${i}`);
  const BUSY = 'thread_demo_busy';
  const BUSY_KID = 'thread_demo_busy_kid';
  const OFTEN = Array.from({ length: 24 }, (_, i) => `thread_demo_often_${i}`);
  const fake = state();
  const t0 = (id: string, title: string, lastActiveAt: number, extra: Record<string, unknown> = {}) => ({ id, title, lastActiveAt, participants: ['opus55'], ...extra });
  fake.threads = [
    ...RECENT.map((id, i) => t0(id, `示例：常聊 ${i + 1}`, now - (i + 1) * MIN)),
    t0(BUSY, '示例：忙线', now - 45_000),
    t0(BUSY_KID, '示例：忙线的子线', now - 20 * MIN, { parentThreadId: BUSY }),
    ...OFTEN.map((id, i) => t0(id, `示例：常去 ${i + 1}`, now - 3 * DAY)),
  ];
  fake.messages = new Map<string, any[]>([
    ...RECENT.map((id, i) => [id, [msg(id, 'owner', now - (i + 1) * MIN - 30_000)]] as [string, any[]]),
    [BUSY, [msg(BUSY, 'owner', now - 5 * MIN), ...Array.from({ length: 40 }, (_, i) => msg(BUSY, 'opus55', now - 4 * MIN + i * 5_000))]],
  ]);
  fake.executions = [];
  fake.constellation = {
    ...constellation(),
    stars: [...OFTEN.map((id, i) => hostStar(id, i + 1, { ownerLastAt: now - 3 * DAY })), hostStar(BUSY, 25, { ownerLastAt: now - 5 * MIN })],
    waiting: [],
    stale: [],
  };
  const g = await boot(fake);
  t.after(g.close);
  assert.ok(!(await g.home()).stars.some((s: any) => s.id === BUSY), 'not among the 24 stars home shows');
  assert.deepEqual((await g.home()).talking.map((s: any) => s.id), [...RECENT.slice(0, 4), BUSY]);
  await until(async () => (await g.upstream.roomSize(`thread:${BUSY_KID}`)) > 0);
  // Later home reads (a mention here) stay at 24; the read of 200 was once.
  const reads = g.upstream.constellationReads.length;
  g.mention(RECENT[0]!);
  await until(() => g.upstream.constellationReads.length > reads);
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(g.upstream.constellationReads.filter((q: string) => q === '?limit=200').length, 1);
  assert.ok(g.upstream.messageReads.every((r: any) => !r.before), 'no older pages are read');
  assert.ok(!g.logs.some((l) => l.message.includes('scores more than')));
});

test('a host with owner times: every thread he spoke in comes from it, not ranked; no read of 200 stars', async (t) => {
  // BUSY is not a star at all (the host scores 200 others higher); its time comes from the owner times.
  const BUSY = 'thread_demo_busy';
  const BUSY_KID = 'thread_demo_busy_kid';
  const fake = state();
  fake.threads.push(
    { id: BUSY, title: '示例：忙线', lastActiveAt: now - 45_000, participants: ['opus55'] },
    { id: BUSY_KID, title: '示例：忙线的子线', lastActiveAt: now - 20 * MIN, participants: ['opus55'], parentThreadId: BUSY },
  );
  fake.messages.set(BUSY, Array.from({ length: 40 }, (_, i) => msg(BUSY, 'opus55', now - 4 * MIN + i * 5_000)));
  fake.ownerTimes = [
    { threadId: BUSY, lastOwnerAt: now - 5 * MIN },
    { threadId: 'thread_demo_long_ago', lastOwnerAt: now - 30 * DAY }, // outside the window: the host leaves it out
  ];
  const g = await boot(fake);
  t.after(g.close);
  assert.ok((await g.home()).talking.some((s: any) => s.id === BUSY));
  await until(async () => (await g.upstream.roomSize(`thread:${BUSY_KID}`)) > 0);
  assert.equal(g.upstream.ownerTimesReads.length, 1);
  const since = Number(new URLSearchParams(g.upstream.ownerTimesReads[0]).get('since'));
  assert.ok(Math.abs(since - (now - 10 * DAY)) < 60_000, `since is ten days back: ${since}`);
  assert.ok(!g.upstream.constellationReads.includes('?limit=200'));
});

test('a talking conversation\'s children: only the ones alive are watched; an old one that runs again joins at the next executions read', async (t) => {
  // A lead conversation keeps every child it ever opened; the ones finished long ago take a room each for nothing.
  const BUSY = 'thread_demo_busy';
  const NEW_KID = 'thread_demo_busy_kid_new';
  const OLD_KID = 'thread_demo_busy_kid_old';
  const OLD_GRANDKID = 'thread_demo_busy_grandkid_old';
  const fake = state();
  fake.threads.push(
    { id: BUSY, title: '示例：指挥线', lastActiveAt: now - 45_000, participants: ['opus55'] },
    { id: NEW_KID, title: '示例：新开的子线', lastActiveAt: now - 20 * MIN, participants: ['opus55'], parentThreadId: BUSY },
    { id: OLD_KID, title: '示例：两个月前的子线', lastActiveAt: now - 60 * DAY, participants: ['opus55'], parentThreadId: BUSY },
    { id: OLD_GRANDKID, title: '示例：两个月前的孙线', lastActiveAt: now - 61 * DAY, participants: ['opus55'], parentThreadId: OLD_KID },
  );
  fake.ownerTimes = [{ threadId: BUSY, lastOwnerAt: now - 5 * MIN }];
  const g = await boot(fake);
  t.after(g.close);
  assert.ok((await g.home()).talking.some((s: any) => s.id === BUSY));
  await until(async () => (await g.upstream.roomSize(`thread:${NEW_KID}`)) > 0);
  assert.equal(await g.upstream.roomSize(`thread:${OLD_KID}`), 0, 'finished two months ago: not watched');
  assert.equal(await g.upstream.roomSize(`thread:${OLD_GRANDKID}`), 0);
  // A cat starts on the old child; the thread list still says two months. The next executions read (every 30 s,
  // here one a spawn heard in the busy conversation asks for) brings it in.
  fake.executions.push({ executionId: 'exec_demo_old_kid', turnInvocationId: 'inv_demo_old_kid', threadId: OLD_KID, catId: 'opus55', startedAt: Date.now(), cancelability: { state: 'cancelable' } });
  g.upstream.io.to(`thread:${BUSY}`).emit('spawn_started', { threadId: BUSY, invocationId: 'inv_demo_busy', targetCats: ['opus55'] });
  await until(async () => (await g.upstream.roomSize(`thread:${OLD_KID}`)) > 0, 3000);
  assert.equal(await g.upstream.roomSize(`thread:${OLD_GRANDKID}`), 0, 'its old child stays out');
});

test('a talking group: its members alive are watched, the ones finished long ago are not; an old one that runs again joins', async (t) => {
  // A hand-made group can hold dozens of conversations finished long ago; the corner list shows the group by the
  // one the owner spoke in last, so the rest take a room each for nothing, as a lead conversation's old children did.
  const LATEST = 'thread_demo_group_latest';
  const ACTIVE = 'thread_demo_group_active';
  const OLD = 'thread_demo_group_old';
  const OLD_KID = 'thread_demo_group_old_kid';
  const fake = state();
  fake.threads.push(
    { id: LATEST, title: '示例：组里刚说过话的', lastActiveAt: now - 2 * MIN, participants: ['opus55'] },
    { id: ACTIVE, title: '示例：组里一小时前动过的', lastActiveAt: now - 60 * MIN, participants: ['opus55'] },
    { id: OLD, title: '示例：组里两个月前的', lastActiveAt: now - 60 * DAY, participants: ['opus55'] },
    { id: OLD_KID, title: '示例：两个月前那条的子线', lastActiveAt: now - 61 * DAY, participants: ['opus55'], parentThreadId: OLD },
  );
  fake.groups = [{ id: 'attention_demo_group', name: '示例：一组', threadIds: [LATEST, ACTIVE, OLD] }];
  fake.ownerTimes = [{ threadId: LATEST, lastOwnerAt: now - 2 * MIN }];
  const g = await boot(fake);
  t.after(g.close);
  assert.ok((await g.home()).talking.some((s: any) => s.kind === 'group'), 'the group is talking');
  await until(async () => (await g.upstream.roomSize(`thread:${ACTIVE}`)) > 0);
  assert.ok((await g.upstream.roomSize(`thread:${LATEST}`)) > 0, 'the one he spoke in last');
  assert.equal(await g.upstream.roomSize(`thread:${OLD}`), 0, 'finished two months ago: not watched');
  assert.equal(await g.upstream.roomSize(`thread:${OLD_KID}`), 0);
  // A cat starts on the old member; the thread list still says two months. The next executions read brings it in.
  fake.executions.push({ executionId: 'exec_demo_group_old', turnInvocationId: 'inv_demo_group_old', threadId: OLD, catId: 'opus55', startedAt: Date.now(), cancelability: { state: 'cancelable' } });
  g.upstream.io.to(`thread:${LATEST}`).emit('spawn_started', { threadId: LATEST, invocationId: 'inv_demo_group_latest', targetCats: ['opus55'] });
  await until(async () => (await g.upstream.roomSize(`thread:${OLD}`)) > 0, 3000);
  assert.equal(await g.upstream.roomSize(`thread:${OLD_KID}`), 0, 'its old child stays out');
});

test('past the most rooms: the children running now and then the most recently active are kept, not the first found', async (t) => {
  const BUSY = 'thread_demo_busy';
  const KIDS = Array.from({ length: 310 }, (_, i) => `thread_demo_busy_kid_${String(i).padStart(3, '0')}`); // kid_000 most recent
  const RUNNING = KIDS.at(-1)!; // the oldest by activity, but a cat runs there now
  const fake = state();
  fake.threads.push(
    { id: BUSY, title: '示例：运维指挥线', lastActiveAt: now - 45_000, participants: ['opus55'] },
    ...KIDS.map((id, i) => ({ id, title: `示例：子线 ${i}`, lastActiveAt: now - (i + 1) * MIN, participants: ['opus55'], parentThreadId: BUSY })),
  );
  fake.ownerTimes = [{ threadId: BUSY, lastOwnerAt: now - 5 * MIN }];
  fake.executions.push({ executionId: 'exec_demo_running_kid', turnInvocationId: 'inv_demo_running_kid', threadId: RUNNING, catId: 'opus55', startedAt: now - MIN, cancelability: { state: 'cancelable' } });
  const g = await boot(fake);
  t.after(g.close);
  assert.ok((await g.home()).talking.some((s: any) => s.id === BUSY));
  await until(async () => (await g.upstream.roomSize(`thread:${RUNNING}`)) > 0);
  assert.ok((await g.upstream.roomSize(`thread:${KIDS[0]}`)) > 0, 'the most recently active child is watched');
  assert.equal(await g.upstream.roomSize(`thread:${KIDS.at(-2)!}`), 0, 'the least recently active one is left out');
});

test('a host that scores more threads than the most stars it gives: said once in the log', async (t) => {
  const fake = state();
  fake.constellation = { ...constellation(), stars: Array.from({ length: 200 }, (_, i) => hostStar(`thread_demo_scored_${i}`, i + 1, { ownerLastAt: now - DAY })) };
  const g = await boot(fake);
  t.after(g.close);
  await g.home();
  await until(() => g.logs.some((l) => l.message.includes('scores more than 200')));
  assert.equal(g.logs.filter((l) => l.message.includes('scores more than 200')).length, 1);
});
