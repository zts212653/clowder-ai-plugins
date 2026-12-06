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
