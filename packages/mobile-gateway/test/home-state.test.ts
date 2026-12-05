// Ordering guards around the owner's labels: a read that started before a switch must not undo it.
// All data is made up.
import assert from 'node:assert/strict';
import test from 'node:test';
import { LabelKeeper } from '../src/state/label-keeper.ts';
import { GatewayStore } from '../src/state/store.ts';
import type { UpstreamClient } from '../src/upstream/http.ts';
import { silentLog } from './helpers.ts';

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
  const keeper = new LabelKeeper({ upstream, store, log: silentLog });
  const poll = keeper.refresh();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(await keeper.ensureHome(), 'lbl_demo_created');
  releaseStale([]);
  await poll;
  assert.equal(store.homeLabelId, 'lbl_demo_created');
});

test('the labels are the ones named 「首页」 and 「指挥」 now: renamed ones lose their meaning, pins write the new one', async () => {
  const store = new GatewayStore();
  let labels: unknown[] = [{ id: 'lbl_demo_old_home', name: '首页' }, { id: 'lbl_demo_old_lead', name: '指挥' }];
  const thread = { id: 'thread_demo_a', title: '示例 A', labels: ['lbl_demo_old_home'] };
  const written: string[][] = [];
  const posts: unknown[] = [];
  const upstream = {
    async json(method: string, path: string, body?: { labels: string[] }) {
      if (method === 'GET' && path === '/api/labels') return labels;
      if (method === 'POST' && path === '/api/labels') posts.push(body);
      if (method === 'GET' && path === `/api/threads/${thread.id}`) return structuredClone(thread);
      if (method === 'PATCH' && path === `/api/threads/${thread.id}`) {
        written.push(body!.labels);
        thread.labels = body!.labels;
        return structuredClone(thread);
      }
      throw new Error(`unexpected ${method} ${path}`);
    },
  } as unknown as UpstreamClient;
  const keeper = new LabelKeeper({ upstream, store, log: silentLog });
  await keeper.refresh();
  assert.deepEqual([store.homeLabelId, store.leadLabelId], ['lbl_demo_old_home', 'lbl_demo_old_lead']);

  // The owner renamed both labels and made new ones with the old names (on the web).
  labels = [
    { id: 'lbl_demo_old_home', name: '示例：工作' },
    { id: 'lbl_demo_new_home', name: ' 首页 ' },
    { id: 'lbl_demo_old_lead', name: '示例：带队' },
  ];
  await keeper.refresh();
  assert.deepEqual([store.homeLabelId, store.leadLabelId], ['lbl_demo_new_home', null]); // a renamed 「指挥」 no longer leads
  assert.equal(await keeper.setOnHome(thread.id, true), true);
  assert.equal(await keeper.setOnHome(thread.id, false), true);
  assert.deepEqual(written, [['lbl_demo_old_home', 'lbl_demo_new_home'], ['lbl_demo_old_home']]); // the renamed label stays on the thread

  labels = [...labels, { id: 'lbl_demo_new_lead', name: '指挥' }];
  await keeper.refresh();
  assert.deepEqual([store.leadLabelId, posts], ['lbl_demo_new_lead', []]); // found, never created
});
