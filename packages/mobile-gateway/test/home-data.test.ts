// The host's home data at the boundary (cat-cafe F124 data contract v1). All data is made up.
import assert from 'node:assert/strict';
import test from 'node:test';
import { HOME_DATA_LIMIT, HOME_ROWS } from '../src/constants.ts';
import { isFolded, parseHomeData, withoutWaiting } from '../src/model/home-data.ts';
import { hostStar } from './fake-upstream.ts';

const AT = 1_795_960_000_000;

const waitingItem = (id: string, threadId: string, at: number, kind = 'mention') => ({
  id,
  kind,
  threadId,
  messageId: `msg_${id}`,
  catId: 'opus55',
  line: `示例：${id}`,
  text: `示例：${id} 的全文`,
  at,
});

test('the numbers are the protocol numbers', () => {
  assert.deepEqual([HOME_ROWS, HOME_DATA_LIMIT], [12, 24]);
});

test('a v1 body is taken in host order; unknown why kinds, malformed entries and unknown waiting kinds are left out', () => {
  const data = parseHomeData({
    v: 1,
    generatedAt: AT,
    allCount: 36,
    stars: [
      hostStar('thread_demo_b', 1, {
        name: ' 示例 B ',
        leadCatId: 'opus55',
        ownerLastAt: AT - 1000,
        waiting: { count: 2, oldestAt: AT - 5000 },
        status: { text: '示例：在跑', asOf: AT - 100, writtenAt: AT - 50 },
        why: [{ kind: 'visits', days14: 3, days60: 9 }, { kind: 'comet', tail: 1 }, { kind: 'rhythm', everyDays: 7 }, { kind: 'pinned' }],
        kids: [
          { threadId: 'thread_demo_kid', title: '示例：月亮', lastActiveAt: AT - 10, running: true, waiting: false },
          { title: '没有 id 的月亮', lastActiveAt: AT },
          ...Array.from({ length: 20 }, (_, i) => ({ threadId: `thread_demo_kid_${i}`, title: '', lastActiveAt: AT - i, running: false, waiting: false })),
        ],
      }),
      { threadId: 'thread_demo_broken', name: '没有名次' },
      hostStar('thread_demo_a', 2, { name: '', status: { text: '  ', asOf: AT } }),
    ],
    waiting: [waitingItem('wait_demo_1', 'thread_demo_b', AT - 5000), waitingItem('wait_demo_2', 'thread_demo_b', AT - 4000, 'repair'), { id: 'wait_demo_3' }],
  });
  assert.ok(data);
  assert.deepEqual([data.generatedAt, data.allCount], [AT, 36]);
  assert.deepEqual(data.stars.map((s) => [s.threadId, s.rank, s.name]), [['thread_demo_b', 1, '示例 B'], ['thread_demo_a', 2, null]]);
  const [b, a] = data.stars;
  assert.deepEqual([b!.leadCatId, b!.ownerLastAt, b!.waiting, b!.status], ['opus55', AT - 1000, { count: 2, oldestAt: AT - 5000 }, { text: '示例：在跑', asOf: AT - 100 }]);
  assert.deepEqual(b!.why, [{ kind: 'visits', days14: 3, days60: 9 }, { kind: 'pinned' }]);
  assert.equal(b!.kids.length, 14);
  assert.deepEqual(b!.kids[0], { threadId: 'thread_demo_kid', title: '示例：月亮', lastActiveAt: AT - 10, running: true, waiting: false });
  assert.deepEqual([a!.status, a!.ownerLastAt, a!.leadCatId], [null, null, null]);
  assert.deepEqual(data.waiting.map((w) => w.id), ['wait_demo_1']);
});

test('stale items: the host\'s order, each a waiting item plus when it reached a week; malformed ones and ones without a valid staleSince left out', () => {
  const stale = (id: string, threadId: string, at: number, staleSince: unknown) => ({ ...waitingItem(id, threadId, at), staleSince });
  const data = parseHomeData({
    v: 1,
    generatedAt: AT,
    allCount: 1,
    stars: [],
    waiting: [waitingItem('wait_demo_now', 'thread_demo_a', AT - 1000)],
    stale: [
      stale('stale_demo_b', 'thread_demo_b', AT - 9 * 86_400_000, AT - 2 * 86_400_000),
      stale('stale_demo_a', 'thread_demo_a', AT - 8 * 86_400_000, AT - 86_400_000),
      stale('stale_demo_nostamp', 'thread_demo_a', AT, undefined),
      stale('stale_demo_badstamp', 'thread_demo_a', AT, 'yesterday'),
      { id: 'stale_demo_broken', staleSince: AT },
    ],
  })!;
  assert.deepEqual(data.stale.map((w) => [w.id, w.threadId, w.staleSince]), [
    ['stale_demo_b', 'thread_demo_b', AT - 2 * 86_400_000],
    ['stale_demo_a', 'thread_demo_a', AT - 86_400_000],
  ]);
  assert.deepEqual(data.stale[0], { ...waitingOfTest('stale_demo_b', 'thread_demo_b', AT - 9 * 86_400_000), staleSince: AT - 2 * 86_400_000 });
  assert.deepEqual(data.waiting.map((w) => w.id), ['wait_demo_now']);
  // A host without the field yet: no stale items.
  assert.deepEqual(parseHomeData({ v: 1, generatedAt: AT, stars: [], waiting: [] })!.stale, []);
});

/** What the parser keeps of `waitingItem(…)`. */
function waitingOfTest(id: string, threadId: string, at: number) {
  return { id, kind: 'mention', threadId, messageId: `msg_${id}`, catId: 'opus55', line: `示例：${id}`, text: `示例：${id} 的全文`, at };
}

test('after: how much the conversation moved since the @, passed through as given; malformed or absent left out', () => {
  const data = parseHomeData({
    v: 1,
    generatedAt: AT,
    stars: [],
    waiting: [
      { ...waitingItem('w_moved', 'thread_demo_a', AT - 5000), after: { messages: 3, lastAt: AT - 1000 } },
      { ...waitingItem('w_quiet', 'thread_demo_a', AT - 4000), after: { messages: 0, lastAt: null } },
      { ...waitingItem('w_none', 'thread_demo_a', AT - 3000) },
      { ...waitingItem('w_bad1', 'thread_demo_a', AT - 2000), after: { messages: '3', lastAt: AT } },
      { ...waitingItem('w_bad2', 'thread_demo_a', AT - 1000), after: { messages: 2, lastAt: 'today' } },
      { ...waitingItem('w_bad3', 'thread_demo_a', AT), after: { lastAt: AT } },
    ],
    stale: [{ ...waitingItem('s_moved', 'thread_demo_b', AT - 9000), staleSince: AT - 2000, after: { messages: 1, lastAt: AT - 8000 } }],
  })!;
  assert.deepEqual(
    data.waiting.map((w) => [w.id, w.after ?? 'none']),
    [
      ['w_moved', { messages: 3, lastAt: AT - 1000 }],
      ['w_quiet', { messages: 0, lastAt: null }],
      ['w_none', 'none'],
      ['w_bad1', 'none'],
      ['w_bad2', 'none'],
      ['w_bad3', 'none'],
    ],
  );
  assert.ok(!Object.hasOwn(data.waiting[2]!, 'after'));
  assert.deepEqual(data.stale[0]!.after, { messages: 1, lastAt: AT - 8000 });
});

test('a body that is not contract v1 is not used', () => {
  for (const body of [null, [], {}, { v: 2, generatedAt: AT, stars: [], waiting: [] }, { v: 1, stars: [], waiting: [] }, { v: 1, generatedAt: AT, stars: {}, waiting: [] }])
    assert.equal(parseHomeData(body), null, JSON.stringify(body));
  assert.deepEqual(parseHomeData({ v: 1, generatedAt: AT, stars: [], waiting: [] }), { generatedAt: AT, stars: [], waiting: [], stale: [], quiet: [], allCount: 0 });
});

test('folded: past the first 12 and not pinned to home', () => {
  assert.deepEqual([isFolded(12, false), isFolded(13, false), isFolded(13, true), isFolded(24, true), isFolded(1, true)], [false, true, false, false, false]);
});

test('Not now drops the items and the stars\' own waiting summaries follow', () => {
  const data = parseHomeData({
    v: 1,
    generatedAt: AT,
    allCount: 3,
    stars: [
      hostStar('thread_demo_a', 1, { waiting: { count: 2, oldestAt: AT - 9000 } }),
      hostStar('thread_demo_b', 2, { waiting: { count: 1, oldestAt: AT - 3000 } }),
    ],
    waiting: [waitingItem('w1', 'thread_demo_a', AT - 9000), waitingItem('w2', 'thread_demo_a', AT - 7000), waitingItem('w3', 'thread_demo_b', AT - 3000)],
  })!;
  const after = withoutWaiting(data, new Set(['w1', 'w3', 'wait_demo_unknown']));
  assert.deepEqual(after.waiting.map((w) => w.id), ['w2']);
  assert.deepEqual(after.stars.map((s) => s.waiting), [{ count: 1, oldestAt: AT - 7000 }, null]);
  assert.equal(withoutWaiting(data, new Set(['wait_demo_unknown'])), data);
});

test('Not now clears only the moons and waiting reasons it emptied; the host\'s other marks stay', () => {
  const kid = (threadId: string, waiting: boolean) => ({ threadId, title: '示例：月亮', lastActiveAt: AT - 1000, running: false, waiting });
  const data = parseHomeData({
    v: 1,
    generatedAt: AT,
    allCount: 2,
    stars: [
      hostStar('thread_demo_a', 1, {
        waiting: { count: 1, oldestAt: AT - 9000 },
        why: [{ kind: 'visits', days14: 1, days60: 2 }, { kind: 'waiting' }],
        kids: [kid('thread_demo_a_kid1', true), kid('thread_demo_a_kid2', true)],
      }),
      // The host lights this moon for a reason the copy does not show: snoozing elsewhere must not clear it.
      hostStar('thread_demo_b', 2, { kids: [kid('thread_demo_b_kid', true)] }),
    ],
    waiting: [waitingItem('a1', 'thread_demo_a', AT - 9000), waitingItem('k1', 'thread_demo_a_kid1', AT - 8000), waitingItem('k2', 'thread_demo_a_kid2', AT - 7000)],
  })!;
  const moons = (d: typeof data) => d.stars.map((s) => s.kids.map((k) => k.waiting));
  const reasons = (d: typeof data) => d.stars.map((s) => s.why.map((w) => w.kind));

  const kidOnly = withoutWaiting(data, new Set(['k1']));
  assert.deepEqual(moons(kidOnly), [[false, true], [true]]);
  assert.deepEqual([kidOnly.stars[0]!.waiting, reasons(kidOnly)[0]], [{ count: 1, oldestAt: AT - 9000 }, ['visits', 'waiting']]); // the star's own item is still there

  const ownOnly = withoutWaiting(data, new Set(['a1']));
  assert.deepEqual(moons(ownOnly), [[true, true], [true]]);
  assert.deepEqual([ownOnly.stars[0]!.waiting, reasons(ownOnly)], [null, [['visits'], []]]);

  const all = withoutWaiting(data, new Set(['a1', 'k1', 'k2']));
  assert.deepEqual(moons(all), [[false, false], [true]]);
  assert.deepEqual([all.stars[0]!.waiting, reasons(all)[0]], [null, ['visits']]);
});
