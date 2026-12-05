// Ordering guards around the owner's labels: a read that started before a switch must not undo it.
// All data is made up.
import assert from 'node:assert/strict';
import test from 'node:test';
import { LabelKeeper, LEAD_LABEL_KEY } from '../src/state/label-keeper.ts';
import { GatewayStore } from '../src/state/store.ts';
import type { UpstreamClient } from '../src/upstream/http.ts';
import { memoryStorage, silentLog } from './helpers.ts';

const HOME = 'lbl_demo_home';
const LEAD = 'lbl_demo_lead';

test('a full threads read that started before an upsert keeps the newer copy of that thread', () => {
  const store = new GatewayStore();
  store.homeLabelId = HOME;
  store.setThreads([
    { id: 'thread_demo_a', title: '示例 A', labels: [] },
    { id: 'thread_demo_gone', title: '示例：被删的' },
  ]);
  const mark = store.threadsMark(); // the slow full list starts here
  store.upsertThread({ id: 'thread_demo_a', title: '示例 A', labels: [HOME] }); // the phone pinned it meanwhile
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

test('pinned is the 「首页」 label and lead is the 「指挥」 label, each on its own; unknown labels mean neither', () => {
  const store = new GatewayStore();
  store.setThreads([
    { id: 'thread_demo_pinned', labels: [HOME] },
    { id: 'thread_demo_lead', labels: [LEAD] },
    { id: 'thread_demo_both', labels: [LEAD, HOME] },
    { id: 'thread_demo_none' },
  ]);
  const ids = ['thread_demo_pinned', 'thread_demo_lead', 'thread_demo_both', 'thread_demo_none', 'thread_demo_missing'];
  // The gateway knows neither label yet.
  assert.deepEqual(ids.map((id) => [store.isOnHome(id), store.isLead(id)]), ids.map(() => [false, false]));
  store.homeLabelId = HOME;
  store.leadLabelId = LEAD;
  assert.deepEqual(
    ids.map((id) => [store.isOnHome(id), store.isLead(id)]),
    [
      [true, false], // only 「首页」: pinned, but a plain conversation
      [false, true],
      [true, true],
      [false, false],
      [false, false],
    ],
  );
});

function fakeLabels(answer: () => unknown[] | Promise<unknown[]>) {
  const posts: unknown[] = [];
  const upstream = {
    async json(method: string, path: string, body?: unknown) {
      if (method === 'GET' && path === '/api/labels') return answer();
      if (method === 'POST' && path === '/api/labels') {
        posts.push(body);
        return { id: 'lbl_demo_created', name: '首页', color: '#E8A33D' };
      }
      throw new Error(`unexpected ${method} ${path}`);
    },
  } as unknown as UpstreamClient;
  return { upstream, posts };
}

test('a labels read that started before the home label was created does not clear it', async () => {
  const store = new GatewayStore();
  let releaseStale!: (labels: unknown[]) => void;
  let reads = 0;
  // The first read is slow and answers with the list from before the label existed.
  const { upstream } = fakeLabels(() => (++reads === 1 ? new Promise((r) => (releaseStale = r)) : []));
  const keeper = new LabelKeeper({ upstream, store, storage: memoryStorage(), log: silentLog });
  const poll = keeper.refresh();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(await keeper.ensureHome(), 'lbl_demo_created');
  releaseStale([]);
  await poll;
  assert.equal(store.homeLabelId, 'lbl_demo_created');
});

test('the 「指挥」 label is found by name, remembered by id, kept when renamed, and never created', async () => {
  const store = new GatewayStore();
  const storage = memoryStorage();
  let labels: unknown[] = [{ id: HOME, name: '首页' }];
  const { upstream, posts } = fakeLabels(() => labels);
  const keeper = new LabelKeeper({ upstream, store, storage, log: silentLog });

  await keeper.refresh();
  await keeper.ensureHome();
  assert.deepEqual([store.homeLabelId, store.leadLabelId, posts], [HOME, null, []]); // no 「指挥」: nobody creates it

  labels = [{ id: HOME, name: '首页' }, { id: LEAD, name: ' 指挥 ' }];
  await keeper.refresh();
  assert.equal(store.leadLabelId, LEAD);
  assert.deepEqual(storage.entries.get(LEAD_LABEL_KEY)?.value, { labelId: LEAD });

  labels = [{ id: HOME, name: '首页' }, { id: LEAD, name: '示例：带队' }, { id: 'lbl_demo_decoy', name: '指挥' }];
  await keeper.refresh();
  assert.equal(store.leadLabelId, LEAD);

  // A new gateway on the same storage knows it before the first labels read answers.
  const fresh = new GatewayStore();
  let release!: (labels: unknown[]) => void;
  const slow = fakeLabels(() => new Promise((r) => (release = r)));
  const restarted = new LabelKeeper({ upstream: slow.upstream, store: fresh, storage, log: silentLog });
  const first = restarted.refresh();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(fresh.leadLabelId, LEAD);
  release(labels);
  await first;
  assert.deepEqual([fresh.leadLabelId, slow.posts], [LEAD, []]);
});
