// Ordering guards around the home label: a read that started before a switch must not undo it.
// All data is made up.
import assert from 'node:assert/strict';
import test from 'node:test';
import { HomeLabelKeeper } from '../src/state/home-label-keeper.ts';
import { GatewayStore } from '../src/state/store.ts';
import type { UpstreamClient } from '../src/upstream/http.ts';
import { memoryStorage, silentLog } from './helpers.ts';

const HOME = 'lbl_demo_home';

test('a full threads read that started before an upsert keeps the newer copy of that thread', () => {
  const store = new GatewayStore();
  store.homeLabelId = HOME;
  store.setThreads([
    { id: 'thread_demo_a', title: '示例 A', labels: [] },
    { id: 'thread_demo_gone', title: '示例：被删的' },
  ]);
  const mark = store.threadsMark(); // the slow full list starts here
  store.upsertThread({ id: 'thread_demo_a', title: '示例 A', labels: [HOME] }); // the phone switched it meanwhile
  store.upsertThread({ id: 'thread_demo_new', title: '示例：刚开的' }); // created meanwhile
  store.setThreads([{ id: 'thread_demo_a', title: '示例 A', labels: [] }], mark);
  assert.equal(store.isOnHome('thread_demo_a'), true);
  assert.ok(store.threads.has('thread_demo_new'));
  assert.ok(!store.threads.has('thread_demo_gone'));
  // The next full read is newer than the upsert: it is the truth again.
  store.setThreads([{ id: 'thread_demo_a', title: '示例 A', labels: [] }], store.threadsMark());
  assert.equal(store.isOnHome('thread_demo_a'), false);
  // A single-thread read that started before an upsert is dropped too.
  const single = store.threadsMark();
  store.upsertThread({ id: 'thread_demo_a', title: '示例 A', labels: [HOME] });
  store.upsertThread({ id: 'thread_demo_a', title: '示例 A', labels: [] }, single);
  assert.equal(store.isOnHome('thread_demo_a'), true);
});

test('a missing labels field is no labels, and no home label means nothing is on home', () => {
  const store = new GatewayStore();
  store.setThreads([{ id: 'thread_demo_a', labels: [HOME] }, { id: 'thread_demo_b' }]);
  assert.equal(store.isOnHome('thread_demo_a'), false); // the gateway knows no home label yet
  store.homeLabelId = HOME;
  assert.deepEqual([store.isOnHome('thread_demo_a'), store.isOnHome('thread_demo_b'), store.isOnHome('thread_demo_missing')], [true, false, false]);
});

test('a labels read that started before the home label was created does not clear it', async () => {
  const store = new GatewayStore();
  let releaseStale!: (labels: unknown[]) => void;
  let reads = 0;
  const upstream = {
    async json(method: string, path: string) {
      if (method === 'GET' && path === '/api/labels') {
        reads++;
        // The first read is slow and answers with the list from before the label existed.
        return reads === 1 ? new Promise((r) => (releaseStale = r)) : [];
      }
      if (method === 'POST' && path === '/api/labels') return { id: 'lbl_demo_created', name: '首页', color: '#E8A33D' };
      throw new Error(`unexpected ${method} ${path}`);
    },
  } as unknown as UpstreamClient;
  const keeper = new HomeLabelKeeper({ upstream, store, storage: memoryStorage(), log: silentLog });
  const poll = keeper.refresh();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(await keeper.ensure(), 'lbl_demo_created');
  releaseStale([]);
  assert.equal(await poll, 'lbl_demo_created');
  assert.equal(store.homeLabelId, 'lbl_demo_created');
});
