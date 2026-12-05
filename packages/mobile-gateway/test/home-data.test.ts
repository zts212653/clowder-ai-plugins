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

test('a body that is not contract v1 is not used', () => {
  for (const body of [null, [], {}, { v: 2, generatedAt: AT, stars: [], waiting: [] }, { v: 1, stars: [], waiting: [] }, { v: 1, generatedAt: AT, stars: {}, waiting: [] }])
    assert.equal(parseHomeData(body), null, JSON.stringify(body));
  assert.deepEqual(parseHomeData({ v: 1, generatedAt: AT, stars: [], waiting: [] }), { generatedAt: AT, stars: [], waiting: [], allCount: 0 });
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
