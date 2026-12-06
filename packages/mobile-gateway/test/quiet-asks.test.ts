// What an @ asks of the owner (construction plan item 10): the host's status cat writes one line (`ask`) or
// finds nothing is asked of him (`quiet`, in no other list); he corrects it in one tap (不用我做 / 要我做), and
// 「忽略」 also clears a quiet one. All data is made up: the repository is public.
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHomeData, withVerdict, type HomeData } from '../src/model/home-data.ts';
import { DeviceRegistry } from '../src/pairing/devices.ts';
import { hostStar } from './fake-upstream.ts';
import { call, until } from './https-client.ts';
import { boot, CHILD, DAY, MIN, now, QUIET, state } from './integration-world.ts';

const AT = 1_795_960_000_000;
const judged = (needsOwner: boolean, by = 'status-cat') => ({ needsOwner, reason: needsOwner ? '示例：要他选一种做法' : '示例：只是告知做完了', by, at: AT - 1000 });
const item = (id: string, threadId: string, at: number, extra: Record<string, unknown> = {}) => ({
  id,
  kind: 'mention',
  threadId,
  messageId: `msg_${id}`,
  catId: 'opus55',
  line: `示例：${id} 的第一行`,
  text: `示例：${id} 的全文`,
  at,
  ...extra,
});

test('ask, judgement and quiet are read at the boundary; an older host has none of them', () => {
  const data = parseHomeData({
    v: 1,
    generatedAt: AT,
    stars: [],
    waiting: [
      item('w_judged', 'thread_demo_a', AT - 5000, { ask: ' 选一种做法 ', judgement: judged(true) }),
      item('w_unread', 'thread_demo_a', AT - 4000, { ask: null, judgement: null }),
      item('w_bad_judgement', 'thread_demo_a', AT - 3000, { ask: '', judgement: { needsOwner: 'yes', by: 'status-cat', at: AT } }),
    ],
    stale: [],
    quiet: [
      item('q_told', 'thread_demo_b', AT - 9000, { ask: null, judgement: judged(false) }),
      item('q_mine', 'thread_demo_b', AT - 8000, { ask: null, judgement: { ...judged(false, 'owner'), reason: '' } }),
      item('q_not_quiet', 'thread_demo_b', AT - 7000, { judgement: judged(true) }), // a quiet item must ask nothing
      item('q_unjudged', 'thread_demo_b', AT - 6000),
    ],
  })!;
  const [judgedItem, unread, bad] = data.waiting;
  assert.equal(judgedItem!.ask, '选一种做法');
  assert.deepEqual(judgedItem!.judgement, judged(true));
  assert.ok(!('ask' in unread!) && !('judgement' in unread!));
  assert.ok(!('ask' in bad!) && !('judgement' in bad!));
  assert.deepEqual(data.quiet.map((w) => [w.id, w.judgement?.by, w.judgement?.reason]), [
    ['q_told', 'status-cat', '示例：只是告知做完了'],
    ['q_mine', 'owner', ''],
  ]);
  assert.deepEqual(parseHomeData({ v: 1, generatedAt: AT, stars: [], waiting: [] })!.quiet, []);
});

function sample(): HomeData {
  return parseHomeData({
    v: 1,
    generatedAt: AT,
    stars: [
      hostStar('thread_demo_a', 1, {
        waiting: { count: 1, oldestAt: AT - 5000 },
        why: [{ kind: 'waiting' }],
        kids: [{ threadId: 'thread_demo_b', title: '示例：子线', lastActiveAt: AT, running: false, waiting: false }],
      }),
      hostStar('thread_demo_b', 2, {}),
    ],
    waiting: [item('w_a', 'thread_demo_a', AT - 5000, { ask: '选一种做法', judgement: judged(true) })],
    stale: [item('s_a', 'thread_demo_a', AT - 9 * DAY, { judgement: judged(true), staleSince: AT - 2 * DAY })],
    quiet: [
      item('q_old', 'thread_demo_b', AT - 8 * DAY, { judgement: judged(false) }),
      item('q_new', 'thread_demo_b', AT - 2000, { judgement: judged(false) }),
    ],
  })!;
}

test('not needed: a waiting @ moves to quiet in time order, his judgement keeps the reason, the star goes dark', () => {
  const data = withVerdict(sample(), 'w_a', false, AT, AT);
  assert.deepEqual(data.waiting, []);
  assert.deepEqual(data.quiet.map((w) => w.id), ['q_old', 'w_a', 'q_new']);
  const moved = data.quiet.find((w) => w.id === 'w_a')!;
  assert.ok(!('ask' in moved), 'his correction keeps the ask only where both say he is needed');
  assert.deepEqual(moved.judgement, { needsOwner: false, reason: '示例：要他选一种做法', by: 'owner', at: AT });
  const star = data.stars[0]!;
  assert.deepEqual([star.waiting, star.why], [null, []]);
  // A stale one too, and it loses its staleSince.
  const fromStale = withVerdict(sample(), 's_a', false, AT, AT).quiet.find((w) => w.id === 's_a')!;
  assert.ok(!('staleSince' in fromStale));
});

test('needed: a quiet @ moves to waiting and lights its star and moon, or to stale once it waited seven days', () => {
  const data = withVerdict(sample(), 'q_new', true, AT, AT);
  assert.deepEqual(data.quiet.map((w) => w.id), ['q_old']);
  assert.deepEqual(data.waiting.map((w) => [w.id, w.judgement?.needsOwner, w.judgement?.by]), [
    ['w_a', true, 'status-cat'],
    ['q_new', true, 'owner'],
  ]);
  const [a, b] = data.stars;
  assert.equal(a!.kids[0]!.waiting, true, 'its moon on the parent lights');
  assert.deepEqual([b!.waiting, b!.why], [{ count: 1, oldestAt: AT - 2000 }, [{ kind: 'waiting' }]]);
  const old = withVerdict(sample(), 'q_old', true, AT, AT);
  assert.deepEqual(old.stale.map((w) => [w.id, w.staleSince]), [
    ['s_a', AT - 2 * DAY],
    ['q_old', AT - DAY],
  ]);
  const same = sample();
  assert.equal(withVerdict(same, 'nowhere', true, AT, AT), same, 'an id in none of the lists changes nothing');
  // Review r4 (P1-1): the host's write time orders his corrections and can run ahead of the clock (after the clock
  // stepped back); the seven days are counted to now, as the host counts them. 6 days 23:55 by the clock: waiting.
  const now = AT - 8 * DAY + 7 * DAY - 5 * 60_000;
  const ahead = withVerdict(sample(), 'q_old', true, now + 10 * 60_000, now);
  assert.ok(ahead.waiting.some((w) => w.id === 'q_old' && w.judgement?.at === now + 10 * 60_000));
  assert.ok(!ahead.stale.some((w) => w.id === 'q_old'));
});

async function paired(world = state(), quietJudgement: Record<string, unknown> = {}) {
  const home = world.constellation as any;
  home.waiting[0] = { ...home.waiting[0], ask: '回一句好或不好', judgement: { needsOwner: true, reason: '示例：要他选', by: 'status-cat', at: now - MIN } };
  home.quiet = [
    { id: 'quiet_demo_done', kind: 'mention', threadId: QUIET, messageId: 'msg_demo_done', catId: 'opus55', line: '示例：做完了，无需操作', text: '示例：做完了，无需操作。', at: now - 3 * DAY, ask: null, judgement: { needsOwner: false, reason: '示例：只是告知', by: 'status-cat', at: now - DAY, ...quietJudgement } },
  ];
  const g = await boot(world);
  const pairOne = async (deviceName: string) => {
    const { code } = await new DeviceRegistry(g.storage).createPairCode();
    const pair = await call(g.port, 'POST', '/v1/pair', { body: { code, deviceName, platform: 'ios' } });
    assert.equal(pair.status, 200);
    return pair.body.deviceKey as string;
  };
  const key = await pairOne('示例 iPhone');
  return {
    ...g,
    key,
    pairOne,
    home: async (as = key) => (await call(g.port, 'GET', '/v1/home', { key: as })).body,
    verdict: (body: unknown, as = key) => call(g.port, 'POST', '/v1/ask/verdict', { key: as, body }),
    dismiss: (body: unknown) => call(g.port, 'POST', '/v1/stale/dismiss', { key, body }),
  };
}

test('home carries the ask, the judgement and the quiet @s; his correction moves one at once and the host keeps it', async (t) => {
  const g = await paired();
  t.after(g.close);
  await until(async () => (await g.home()).quiet?.length === 1);
  const home = await g.home();
  const child = home.waiting.find((w: any) => w.id === 'wait_demo_child');
  assert.equal(child.ask, '回一句好或不好');
  assert.deepEqual(child.judgement, { needsOwner: true, reason: '示例：要他选', by: 'status-cat', at: now - MIN });
  const approval = home.waiting.find((w: any) => w.id === 'wait_demo_learn');
  assert.ok(!('ask' in approval) && !('judgement' in approval), 'approvals are not judged');
  assert.deepEqual(home.quiet.map((w: any) => [w.id, w.conversationName, w.cat?.id, w.judgement.reason]), [['quiet_demo_done', '没人说话的线', 'opus55', '示例：只是告知']]);

  // 不用我做: the host gets it with the session guard; the answer orders after every home built before it.
  const res = await g.verdict({ id: 'wait_demo_child', needsOwner: false });
  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(res.body).sort(), ['id', 'needsOwner', 'run', 'version']);
  assert.ok(res.body.run === home.run && res.body.version > home.version);
  const sent = g.upstream.verdicts.at(-1);
  assert.deepEqual(sent.body, { id: 'wait_demo_child', needsOwner: false });
  assert.ok(sent.csrf && sent.origin, 'session CSRF and the local Origin');
  const after = await g.home();
  assert.ok(after.version > res.body.version);
  assert.ok(!after.waiting.some((w: any) => w.id === 'wait_demo_child'));
  const quiet = after.quiet.find((w: any) => w.id === 'wait_demo_child');
  assert.deepEqual([quiet.judgement.by, quiet.judgement.needsOwner, 'ask' in quiet], ['owner', false, false]);
  assert.equal(after.talking.find((s: any) => s.id === CHILD)?.needsYou ?? 0, 0);

  // 要我做 on the quiet one he had: back in waiting; the host's next read agrees.
  assert.equal((await g.verdict({ id: 'quiet_demo_done', needsOwner: true })).status, 200);
  const back = await g.home();
  assert.deepEqual(back.quiet.map((w: any) => w.id), ['wait_demo_child']);
  assert.ok(back.waiting.some((w: any) => w.id === 'quiet_demo_done' && w.judgement.by === 'owner'));
  await new Promise((r) => setTimeout(r, 1500)); // past the gateway's home read after a write
  const read = await g.home();
  assert.deepEqual(read.quiet.map((w: any) => w.id), ['wait_demo_child']);
  assert.ok(read.waiting.some((w: any) => w.id === 'quiet_demo_done'));
});

test('his correction: an approval or an id the host does not list is 404, bad bodies 400, a host error 502; nothing moves', async (t) => {
  const g = await paired();
  t.after(g.close);
  await until(async () => (await g.home()).quiet?.length === 1);
  for (const id of ['wait_demo_learn', 'wait_demo_nowhere']) {
    const res = await g.verdict({ id, needsOwner: false });
    assert.deepEqual([res.status, res.body.code], [404, 'ask_not_listed'], id);
  }
  const forwarded = g.upstream.verdicts.length;
  for (const body of [{}, { id: 'wait_demo_child' }, { id: 'wait_demo_child', needsOwner: 'no' }, { id: '', needsOwner: false }, { id: 'x'.repeat(601), needsOwner: false }, { id: 7, needsOwner: true }]) {
    const res = await g.verdict(body);
    assert.deepEqual([res.status, res.body.code], [400, 'bad_request'], JSON.stringify(body).slice(0, 60));
  }
  assert.equal(g.upstream.verdicts.length, forwarded);
  g.upstream.state.verdictStatus = 503;
  assert.deepEqual([(await g.verdict({ id: 'wait_demo_child', needsOwner: false })).status], [502]);
  delete g.upstream.state.verdictStatus;
  const home = await g.home();
  assert.ok(home.waiting.some((w: any) => w.id === 'wait_demo_child'));
  assert.deepEqual(home.quiet.map((w: any) => w.id), ['quiet_demo_done']);
  const anonymous = await call(g.port, 'POST', '/v1/ask/verdict', { body: { id: 'wait_demo_child', needsOwner: false } });
  assert.equal(anonymous.status, 401);
});

test('two devices correct the same @ and the first answer comes back last: the copy keeps the host\'s last word', async (t) => {
  // Review r1 (P1-2): each device writes in its own order, but the gateway applied every answer as it came. A's
  // 要我做 is written first and its answer held; B's 不用我做 is written after it and answered; then A's answer
  // arrives while the host cannot be read. The host's last word is B's: quiet.
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const world = state();
  world.holdVerdictAnswer = (body) => (body.needsOwner ? held : undefined);
  const g = await paired(world);
  t.after(g.close);
  const other = await g.pairOne('示例 iPad');
  await until(async () => (await g.home()).quiet?.length === 1);
  const first = g.verdict({ id: 'quiet_demo_done', needsOwner: true });
  await until(() => g.upstream.verdicts.length === 1);
  assert.equal((await g.verdict({ id: 'quiet_demo_done', needsOwner: false }, other)).status, 200);
  await until(async () => (await g.home(other)).quiet.some((w: any) => w.id === 'quiet_demo_done' && w.judgement.by === 'owner'));
  await new Promise((r) => setTimeout(r, 1500)); // the gateway's read after B's write has landed
  g.upstream.state.constellationStatus = 503;
  release();
  assert.equal((await first).status, 200, 'the host did take A: it answers 200');
  for (const as of [g.key, other]) {
    const home = await g.home(as);
    assert.deepEqual(home.quiet.map((w: any) => w.id), ['quiet_demo_done'], 'still quiet, as the host has it');
    assert.ok(!home.waiting.some((w: any) => w.id === 'quiet_demo_done'));
  }
});

test('two devices correct the same @ and the one sent first is written last: the copy keeps the host\'s last word', async (t) => {
  // Review r2 (P1): when a request was sent says nothing of when the host wrote it. A's 要我做 is delayed on its
  // way in; B's 不用我做 is written and answered, and the gateway reads quiet; then A reaches the host, is written
  // last and answered while the host cannot be read. The host's last word is A's: waiting.
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const world = state();
  world.holdVerdictWrite = (body) => (body.needsOwner ? held : undefined);
  const g = await paired(world);
  t.after(g.close);
  const other = await g.pairOne('示例 iPad');
  await until(async () => (await g.home()).quiet?.length === 1);
  const first = g.verdict({ id: 'quiet_demo_done', needsOwner: true });
  await new Promise((r) => setTimeout(r, 200)); // A is on its way, not yet written
  assert.equal((await g.verdict({ id: 'quiet_demo_done', needsOwner: false }, other)).status, 200);
  await until(async () => (await g.home(other)).quiet.some((w: any) => w.id === 'quiet_demo_done' && w.judgement.by === 'owner'));
  await new Promise((r) => setTimeout(r, 1500)); // the gateway's read after B's write has landed
  g.upstream.state.constellationStatus = 503;
  release();
  assert.equal((await first).status, 200, 'the host took A last: it answers 200');
  for (const as of [g.key, other]) {
    const home = await g.home(as);
    assert.ok(home.waiting.some((w: any) => w.id === 'quiet_demo_done' && w.judgement.needsOwner === true), 'in waiting, as the host has it');
    assert.ok(!home.quiet.some((w: any) => w.id === 'quiet_demo_done'));
  }
});

test('two corrections of one @ written in the same millisecond: the later write is the host\'s last word', async (t) => {
  // Review r3 (P1-1): the host orders his corrections of one @ by when it wrote them, also within one millisecond;
  // the copy follows that order. A's 要我做 is written and answered, then B's 不用我做 in the same millisecond,
  // and the host cannot be read after: quiet, as the host has it.
  const world = state();
  const clock = Date.now();
  world.verdictClock = () => clock;
  const g = await paired(world);
  t.after(g.close);
  const other = await g.pairOne('示例 iPad');
  await until(async () => (await g.home()).quiet?.length === 1);
  g.upstream.state.constellationStatus = 503;
  assert.equal((await g.verdict({ id: 'quiet_demo_done', needsOwner: true })).status, 200);
  assert.equal((await g.verdict({ id: 'quiet_demo_done', needsOwner: false }, other)).status, 200);
  for (const as of [g.key, other]) {
    const home = await g.home(as);
    assert.deepEqual(home.quiet.map((w: any) => [w.id, w.judgement.by, w.judgement.at]), [['quiet_demo_done', 'owner', clock + 1]]);
    assert.ok(!home.waiting.some((w: any) => w.id === 'quiet_demo_done'));
  }
});

test('a host answering a correction without its write time still wrote it: 200, placed by when the gateway got it', async (t) => {
  // Review r4 (P1-2): a Cat Café host from before `at` has the route and writes the correction; calling it failed
  // would be false. It moves at once, stamped with the gateway's clock (the host's machine).
  // Review r5: without `at` nothing orders it against what the copy shows, so it is not compared: here his last
  // correction was stamped before the clock stepped back (ten minutes ahead of now), and it still moves.
  const world = state();
  world.verdictAnswer = (body) => ({ id: body.id, needsOwner: body.needsOwner });
  const g = await paired(world, { by: 'owner', at: Date.now() + 10 * 60_000 });
  t.after(g.close);
  await until(async () => (await g.home()).quiet?.length === 1);
  g.upstream.state.constellationStatus = 503;
  const before = Date.now();
  assert.equal((await g.verdict({ id: 'quiet_demo_done', needsOwner: true })).status, 200);
  const moved = (await g.home()).waiting.find((w: any) => w.id === 'quiet_demo_done');
  assert.equal(moved?.judgement.by, 'owner');
  assert.ok(moved.judgement.at >= before && moved.judgement.at <= Date.now());
});

test('忽略 also clears a quiet @: it leaves home at once and stays gone', async (t) => {
  const g = await paired();
  t.after(g.close);
  await until(async () => (await g.home()).quiet?.length === 1);
  const res = await g.dismiss({ ids: ['quiet_demo_done'] });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.dismissed, ['quiet_demo_done']);
  assert.deepEqual((await g.home()).quiet, []);
  await new Promise((r) => setTimeout(r, 1500));
  assert.deepEqual((await g.home()).quiet, []);
});
