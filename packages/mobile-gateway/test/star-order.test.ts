// Which conversations are on home is the host's score; their order is by activity (the owner, 12-05: a
// conversation with a cat at work belongs on top). Rows first, then the folded ones; within each, a cat
// running (running > 0 or an active status) first, then the most recently active, ties by rank.
// All data is made up.
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHomeData } from '../src/model/home-data.ts';
import { Presenter } from '../src/model/present.ts';
import { GatewayStore } from '../src/state/store.ts';
import { hostStar } from './fake-upstream.ts';

const NOW = 1_795_960_000_000;
const MIN = 60_000;
const HOME = 'lbl_demo_home';

test('stars: rows then folded; running first, then newest, ties by rank; rank and folded keep their meaning', () => {
  const store = new GatewayStore(() => NOW);
  store.homeLabelIds = [HOME];
  const star = (id: string, rank: number, ago: number) => hostStar(id, rank, { lastActiveAt: NOW - ago * MIN });
  const ids = ['a', 'b', 'c', 'c_kid', 'd', 'e', 'f', 'g', 'h', 'i', 'j'].map((x) => `thread_demo_${x}`);
  store.setThreads(
    ids.map((id) => ({
      id,
      title: id,
      lastActiveAt: 0,
      ...(id.endsWith('c_kid') ? { parentThreadId: 'thread_demo_c' } : {}),
      ...(id.endsWith('_f') || id.endsWith('_j') ? { labels: [HOME] } : {}), // pinned
    })),
  );
  store.setExecutions([
    { executionId: 'exec_demo_kid', threadId: 'thread_demo_c_kid', catId: 'opus55', startedAt: NOW - MIN }, // c: running > 0
    { executionId: 'exec_demo_d', threadId: 'thread_demo_d', catId: 'opus55', startedAt: NOW - MIN }, // d: its own cat thinks
    { executionId: 'exec_demo_h', threadId: 'thread_demo_h', catId: 'opus55', startedAt: NOW - MIN },
    { executionId: 'exec_demo_j', threadId: 'thread_demo_j', catId: 'opus55', startedAt: NOW - MIN },
  ]);
  store.homeData = parseHomeData({
    v: 1,
    generatedAt: NOW,
    allCount: 10,
    waiting: [],
    stars: [
      star('thread_demo_a', 1, 50),
      star('thread_demo_b', 2, 10),
      star('thread_demo_c', 3, 100),
      star('thread_demo_d', 4, 200),
      star('thread_demo_e', 5, 10), // the same time as b: rank decides
      star('thread_demo_f', 13, 5), // pinned past 12: a row
      star('thread_demo_g', 14, 1),
      star('thread_demo_h', 15, 300), // folded, running
      star('thread_demo_i', 16, 1), // folded, the same time as g
      star('thread_demo_j', 20, 400), // pinned, running
    ],
  });
  const home = new Presenter(store).home();
  const short = (id: string) => id.replace('thread_demo_', '');
  assert.deepEqual(
    home.stars.map((s) => [short(s.id), s.rank, s.folded]),
    [
      ['c', 3, false],
      ['d', 4, false],
      ['j', 20, false],
      ['f', 13, false],
      ['b', 2, false],
      ['e', 5, false],
      ['a', 1, false],
      ['h', 15, true],
      ['g', 14, true],
      ['i', 16, true],
    ],
  );
  assert.deepEqual([home.stars[0]!.running, home.stars[1]!.status.kind], [1, 'thinking']);
});

test('onHome from the host decides which stars are home rows (construction plan item 14); without it, the old rule', () => {
  const build = (withOnHome: boolean) => {
    const store = new GatewayStore(() => NOW);
    store.homeLabelIds = [HOME];
    const ids = ['a', 'b', 'c', 'd'].map((x) => `thread_demo_${x}`);
    store.setThreads(ids.map((id) => ({ id, title: id, lastActiveAt: 0, ...(id.endsWith('_d') ? { labels: [HOME] } : {}) })));
    const star = (id: string, rank: number, onHome: boolean, ago: number) =>
      hostStar(id, rank, { lastActiveAt: NOW - ago * MIN, ...(withOnHome ? { onHome } : {}) });
    store.homeData = parseHomeData({
      v: 1,
      generatedAt: NOW,
      allCount: 4,
      waiting: [],
      stars: [
        star('thread_demo_a', 1, false, 1), // the host left it off home
        star('thread_demo_b', 15, true, 2), // the host put it on home past 12
        star('thread_demo_c', 2, true, 3),
        star('thread_demo_d', 13, false, 4), // pinned here a moment ago; the host has not ranked it again yet: a row already
      ],
    });
    return store;
  };
  const short = (id: string) => id.replace('thread_demo_', '');
  const host = build(true);
  assert.deepEqual(new Presenter(host).home().stars.map((s) => [short(s.id), s.folded]), [['b', false], ['c', false], ['d', false], ['a', true]]);
  assert.deepEqual([...host.homeRows()].map(short).sort(), ['b', 'c', 'd'], 'the rows whose messages are pushed follow it too');
  const older = build(false);
  assert.deepEqual(new Presenter(older).home().stars.map((s) => [short(s.id), s.folded]), [['a', false], ['c', false], ['d', false], ['b', true]]);
  assert.deepEqual([...older.homeRows()].map(short).sort(), ['a', 'c', 'd']);
});

test('homeOrder from the host orders the home rows (construction plan item 15), the folded ones after; without it, by activity', () => {
  const store = new GatewayStore(() => NOW);
  store.homeLabelIds = [HOME];
  const ids = ['a', 'b', 'c', 'd'].map((x) => `thread_demo_${x}`);
  store.setThreads(ids.map((id) => ({ id, title: id, lastActiveAt: 0 })));
  store.setExecutions([{ executionId: 'exec_demo_c', threadId: 'thread_demo_c', catId: 'opus55', startedAt: NOW - MIN }]);
  const place = (homeOrder?: number) => (homeOrder === undefined ? { onHome: false } : { onHome: true, homeOrder });
  const build = (withOrder: boolean) => {
    store.homeData = parseHomeData({
      v: 1,
      generatedAt: NOW,
      allCount: 4,
      waiting: [],
      stars: [
        // a: seen and quiet, so the host sinks it below b (unread) and c (running) though it moved last
        hostStar('thread_demo_a', 1, { lastActiveAt: NOW - 1 * MIN, ...(withOrder ? place(3) : { onHome: true }), unread: false, lastOtherAt: NOW - 1 * MIN }),
        hostStar('thread_demo_b', 2, { lastActiveAt: NOW - 9 * MIN, ...(withOrder ? place(1) : { onHome: true }), unread: true, lastOtherAt: NOW - 9 * MIN }),
        hostStar('thread_demo_c', 3, { lastActiveAt: NOW - 5 * MIN, ...(withOrder ? place(2) : { onHome: true }), unread: false, lastOtherAt: NOW - 5 * MIN }),
        hostStar('thread_demo_d', 13, { lastActiveAt: NOW, ...place(), lastOtherAt: NOW }),
      ],
    });
    return new Presenter(store).home().stars.map((s) => [s.id.replace('thread_demo_', ''), s.folded]);
  };
  assert.deepEqual(build(true), [['b', false], ['c', false], ['a', false], ['d', true]]);
  assert.deepEqual(build(false), [['c', false], ['a', false], ['b', false], ['d', true]], 'a host without homeOrder: running first, then newest');
});

test('unread on a home star is the host\'s (his read position), else the gateway\'s own count', () => {
  const store = new GatewayStore(() => NOW);
  const ids = ['a', 'b', 'c'].map((x) => `thread_demo_${x}`);
  store.setThreads(ids.map((id) => ({ id, title: id, lastActiveAt: 0 })));
  for (const id of ids) store.threads.get(id)!.unread = 2; // messages the gateway saw while the phone was not looking
  store.homeData = parseHomeData({
    v: 1,
    generatedAt: NOW,
    allCount: 3,
    waiting: [],
    stars: [
      hostStar('thread_demo_a', 1, { onHome: true, homeOrder: 1, unread: false }), // read on the desktop
      hostStar('thread_demo_b', 2, { onHome: true, homeOrder: 2, unread: true }),
      hostStar('thread_demo_c', 3, {}), // an older host
    ],
  });
  const unread = Object.fromEntries(new Presenter(store).home().stars.map((s) => [s.id.replace('thread_demo_', ''), s.unread]));
  assert.deepEqual(unread, { a: 0, b: 2, c: 2 });
});
