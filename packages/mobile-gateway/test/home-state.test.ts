// Ordering guards around the owner's labels: a read that started before a switch must not undo it.
// All data is made up.
import assert from 'node:assert/strict';
import test from 'node:test';
import { HOME_LABEL_COLOR } from '../src/model/labels.ts';
import { LabelKeeper } from '../src/state/label-keeper.ts';
import { GatewayStore } from '../src/state/store.ts';
import { UpstreamError, type UpstreamClient } from '../src/upstream/http.ts';
import { applyLabelByName } from './fake-upstream.ts';
import { silentLog } from './helpers.ts';

const HOME = 'lbl_demo_home';
const LEAD = 'lbl_demo_lead';

test('a full threads read that started before an upsert keeps the newer copy of that thread', () => {
  const store = new GatewayStore();
  store.homeLabelIds = [HOME];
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
  store.homeLabelIds = [HOME];
  store.leadLabelIds = [LEAD];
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

const PIN = { labelByName: { name: '首页', present: true, createIfMissing: { color: HOME_LABEL_COLOR } } };
const UNPIN = { labelByName: { name: '首页', present: false } };

/**
 * A host with the owner's labels (`labels()`, the live list) and some threads: `GET /api/labels` and
 * `PATCH /api/threads/:id` with `labelByName` (as cat-cafe #7880). Anything else, a thread read included,
 * fails the test: the pin is one atomic write. `readLabels` may answer a read itself (a slow one).
 */
function fakeHost(
  labels: () => any[],
  threads: Map<string, { id: string; title: string; labels: string[] }>,
  readLabels?: () => unknown,
  /** Runs after a PATCH was applied and before its answer is sent: a promise holds the answer. */
  holdPatch?: () => Promise<void> | undefined,
) {
  const patches: Array<[string, unknown]> = [];
  const upstream = {
    async json(method: string, path: string, body?: { labelByName?: unknown }) {
      if (method === 'GET' && path === '/api/labels') return readLabels?.() ?? structuredClone(labels());
      const id = decodeURIComponent(path.replace('/api/threads/', ''));
      const thread = threads.get(id);
      if (method === 'PATCH' && path.startsWith('/api/threads/')) {
        patches.push([id, body]);
        if (!thread) throw new UpstreamError(404, { error: 'Thread not found' }, 'not found');
        const done = applyLabelByName(labels(), thread, body?.labelByName, () => 'lbl_demo_created');
        if (done.status !== 200) throw new UpstreamError(done.status, { error: done.error }, 'refused');
        const answer = structuredClone(thread);
        await holdPatch?.();
        return answer;
      }
      throw new Error(`unexpected ${method} ${path}`);
    },
  } as unknown as UpstreamClient;
  return { upstream, patches };
}

const threadsOf = (entries: Array<[string, string[]]>) => new Map(entries.map(([id, labels]) => [id, { id, title: '示例', labels }]));

test('a labels read that started before the host created 「首页」 on a pin does not clear it', async () => {
  const store = new GatewayStore();
  const labels: any[] = [];
  let releaseStale!: (labels: unknown[]) => void;
  let reads = 0;
  // The first read is slow and answers with the list from before the label existed.
  const host = fakeHost(() => labels, threadsOf([['thread_demo_a', []]]), () => (++reads === 1 ? new Promise((r) => (releaseStale = r)) : undefined));
  const keeper = new LabelKeeper({ upstream: host.upstream, store, log: silentLog });
  const poll = keeper.refresh();
  await new Promise((r) => setTimeout(r, 10));
  store.setThreads([{ id: 'thread_demo_a', labels: [] }]);
  assert.equal(await keeper.setOnHome('thread_demo_a', true), true); // answered without waiting for the labels
  assert.deepEqual([host.patches, reads, store.isOnHome('thread_demo_a')], [[['thread_demo_a', PIN]], 1, true]); // its read waits for the slow one
  releaseStale([]);
  await poll;
  await keeper.refresh(); // the read asked for after the pin (shared with this ask) has run by now
  assert.deepEqual([store.homeLabelIds, store.pinOverrides.size, store.isOnHome('thread_demo_a')], [['lbl_demo_created'], 0, true]);
});

test('the labels are the ones named 「首页」 and 「指挥」 now: renamed ones lose their meaning, pins go by the name', async () => {
  const store = new GatewayStore();
  let labels: any[] = [{ id: 'lbl_demo_old_home', name: '首页' }, { id: 'lbl_demo_old_lead', name: '「指挥」' }];
  const threads = threadsOf([['thread_demo_a', ['lbl_demo_old_home']]]);
  const host = fakeHost(() => labels, threads);
  const keeper = new LabelKeeper({ upstream: host.upstream, store, log: silentLog });
  await keeper.refresh();
  assert.deepEqual([store.homeLabelIds, store.leadLabelIds], [['lbl_demo_old_home'], ['lbl_demo_old_lead']]);

  // The owner renamed both labels and made a new one with the old home name (on the web).
  labels = [
    { id: 'lbl_demo_old_home', name: '示例：工作' },
    { id: 'lbl_demo_new_home', name: '首页' },
    { id: 'lbl_demo_old_lead', name: '示例：带队' },
  ];
  await keeper.refresh();
  assert.deepEqual([store.homeLabelIds, store.leadLabelIds], [['lbl_demo_new_home'], []]); // a renamed 「指挥」 no longer leads
  const states: string[][] = [];
  for (const on of [true, false]) {
    assert.equal(await keeper.setOnHome('thread_demo_a', on), true);
    states.push([...threads.get('thread_demo_a')!.labels]);
  }
  assert.deepEqual(states, [['lbl_demo_old_home', 'lbl_demo_new_home'], ['lbl_demo_old_home']]); // the renamed label stays on the thread
  assert.deepEqual(host.patches.map(([, body]) => body), [PIN, UNPIN]);

  labels = [...labels, { id: 'lbl_demo_new_lead', name: '「指挥」' }];
  await keeper.refresh();
  assert.deepEqual(store.leadLabelIds, ['lbl_demo_new_lead']);
});

test('two labels named 「首页」 (or 「指挥」): either one counts, unpin removes every one, pin adds the first', async () => {
  const store = new GatewayStore();
  const labels = [
    { id: 'lbl_demo_home_1', name: '首页' },
    { id: 'lbl_demo_work', name: '示例：工作' },
    { id: 'lbl_demo_home_2', name: '首页' },
    { id: 'lbl_demo_lead_1', name: '「指挥」' },
    { id: 'lbl_demo_lead_2', name: '「指挥」' },
  ];
  const threads = threadsOf([
    ['thread_demo_second', ['lbl_demo_home_2']],
    ['thread_demo_both', ['lbl_demo_home_1', 'lbl_demo_work', 'lbl_demo_home_2', 'lbl_demo_lead_2']],
    ['thread_demo_neither', ['lbl_demo_work']],
  ]);
  const host = fakeHost(() => labels, threads);
  const keeper = new LabelKeeper({ upstream: host.upstream, store, log: silentLog });
  await keeper.refresh();
  store.setThreads([...threads.values()]);
  assert.deepEqual(
    [...threads.keys()].map((id) => [id, store.isOnHome(id), store.isLead(id)]),
    [
      ['thread_demo_second', true, false], // only the second 「首页」: pinned all the same
      ['thread_demo_both', true, true], // only the second 「指挥」: lead all the same
      ['thread_demo_neither', false, false],
    ],
  );
  await keeper.setOnHome('thread_demo_second', true); // already pinned: the host changes nothing
  await keeper.setOnHome('thread_demo_both', false);
  await keeper.setOnHome('thread_demo_neither', true);
  assert.deepEqual(
    [...threads.values()].map((t) => t.labels),
    [
      ['lbl_demo_home_2'],
      ['lbl_demo_work', 'lbl_demo_lead_2'], // every 「首页」 off, the rest kept in order
      ['lbl_demo_work', 'lbl_demo_home_1'], // the first 「首页」 in the owner's list
    ],
  );
  assert.deepEqual([store.isOnHome('thread_demo_both'), store.isOnHome('thread_demo_neither')], [false, true]);
  assert.equal(await keeper.setOnHome('thread_demo_missing', true), false); // the host has no such thread
});

test('a pin whose labels read failed keeps its state against a labels read that was already under way; a later read takes over', async () => {
  const store = new GatewayStore();
  const labels: any[] = []; // no 「首页」 yet: the pin creates it
  let releaseOld!: (labels: unknown[]) => void;
  let reads = 0;
  const host = fakeHost(() => labels, threadsOf([['thread_demo_a', []]]), () => {
    reads++;
    if (reads === 1) return new Promise((r) => (releaseOld = r)); // a poll that started before the pin
    if (reads === 2) return Promise.reject(new UpstreamError(503, { error: 'unavailable' }, 'labels unavailable'));
    return undefined; // answers again, with the label the pin created
  });
  const keeper = new LabelKeeper({ upstream: host.upstream, store, log: silentLog });
  try {
    const poll = keeper.refresh();
    await new Promise((r) => setTimeout(r, 10));
    store.setThreads([{ id: 'thread_demo_a', labels: [] }]);
    assert.equal(await keeper.setOnHome('thread_demo_a', true), true);
    assert.equal(store.isOnHome('thread_demo_a'), true); // the answered state, though the label's id is unknown
    releaseOld([]); // the old poll lands with the list from before the pin
    await poll;
    assert.equal(store.isOnHome('thread_demo_a'), true);
    await keeper.refresh(); // a read that started after the pin
    assert.deepEqual([store.pinOverrides.size, store.homeLabelIds, store.isOnHome('thread_demo_a')], [0, ['lbl_demo_created'], true]);
  } finally {
    keeper.stop();
  }
});

const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

test('an unpin whose labels read lands late cannot clear the pin written after it (reviewer\'s repro)', async () => {
  const store = new GatewayStore();
  const labels: any[] = []; // no 「首页」 yet: the pin creates it
  let releaseOld!: () => void;
  let reads = 0;
  const host = fakeHost(() => labels, threadsOf([['thread_demo_a', []]]), () => {
    reads++;
    if (reads === 1) {
      const asNow = structuredClone(labels); // the unpin's read is made now (no 「首页」) and lands late
      return new Promise((r) => (releaseOld = () => r(asNow)));
    }
    if (reads === 2) return Promise.reject(new UpstreamError(503, { error: 'unavailable' }, 'labels unavailable'));
    return undefined;
  });
  const keeper = new LabelKeeper({ upstream: host.upstream, store, log: silentLog });
  try {
    store.setThreads([{ id: 'thread_demo_a', labels: [] }]);
    const unpin = keeper.setOnHome('thread_demo_a', false);
    await tick();
    const pin = keeper.setOnHome('thread_demo_a', true);
    await tick(50);
    releaseOld();
    assert.deepEqual(await Promise.all([unpin, pin]), [true, true]);
    assert.equal(store.isOnHome('thread_demo_a'), true); // the host has 「首页」 on it: home must say pinned
  } finally {
    keeper.stop();
  }
});

test('two writes for one conversation reach the host one after another, so their answers cannot cross', async () => {
  const store = new GatewayStore();
  const labels: any[] = [{ id: 'lbl_demo_home', name: '首页' }];
  const threads = threadsOf([['thread_demo_a', []]]);
  let releaseFirst!: () => void;
  let patches = 0;
  const host = fakeHost(() => labels, threads, undefined, () => (++patches === 1 ? new Promise<void>((r) => (releaseFirst = r)) : undefined));
  const keeper = new LabelKeeper({ upstream: host.upstream, store, log: silentLog });
  try {
    await keeper.refresh();
    store.setThreads([...threads.values()]);
    const pin = keeper.setOnHome('thread_demo_a', true); // its answer is held
    await tick();
    const unpin = keeper.setOnHome('thread_demo_a', false);
    await tick(50);
    assert.equal(host.patches.length, 1); // the unpin waits for the pin's answer
    releaseFirst();
    await Promise.all([pin, unpin]);
    assert.deepEqual([threads.get('thread_demo_a')!.labels, store.threads.get('thread_demo_a')!.labels, store.isOnHome('thread_demo_a')], [[], [], false]);
  } finally {
    keeper.stop();
  }
});

test('while the labels keep failing after a pin, they are read again 1 s, 2 s, 4 s … at most 60 s apart until one succeeds; that read tells home', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const store = new GatewayStore();
  const labels: any[] = [];
  let failing = true;
  let reads = 0;
  const host = fakeHost(() => labels, threadsOf([['thread_demo_a', []]]), () => {
    reads++;
    return failing ? Promise.reject(new UpstreamError(503, { error: 'unavailable' }, 'labels unavailable')) : undefined;
  });
  let changes = 0;
  store.listen(() => changes++); // the store tells whoever listens (Sync) when what home shows may have changed
  const keeper = new LabelKeeper({ upstream: host.upstream, store, log: silentLog });
  const advance = async (ms: number) => {
    t.mock.timers.tick(ms);
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  try {
    store.setThreads([{ id: 'thread_demo_a', labels: [] }]);
    await keeper.setOnHome('thread_demo_a', true); // its labels read fails: pinned by the answered state
    for (let i = 0; i < 20; i++) await Promise.resolve(); // that failure schedules the first retry
    assert.deepEqual([reads, store.isOnHome('thread_demo_a')], [1, true]);
    const seen: number[] = [];
    for (const wait of [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]) {
      await advance(wait - 1);
      seen.push(reads);
      await advance(1);
    }
    assert.deepEqual(seen, [1, 2, 3, 4, 5, 6, 7, 8]); // each retry waited exactly as long as planned
    assert.equal(reads, 9);
    failing = false;
    changes = 0;
    await advance(60000);
    assert.deepEqual([reads, store.pinOverrides.size, store.homeLabelIds, changes > 0], [10, 0, ['lbl_demo_created'], true]);
    await advance(600_000);
    assert.equal(reads, 10); // nothing left to wait for: no more reads
  } finally {
    keeper.stop();
  }
});

test('stop() cancels the retries', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const store = new GatewayStore();
  let reads = 0;
  const host = fakeHost(() => [], threadsOf([['thread_demo_a', []]]), () => {
    reads++;
    return Promise.reject(new UpstreamError(503, { error: 'unavailable' }, 'labels unavailable'));
  });
  const keeper = new LabelKeeper({ upstream: host.upstream, store, log: silentLog });
  store.setThreads([{ id: 'thread_demo_a', labels: [] }]);
  await keeper.setOnHome('thread_demo_a', true);
  keeper.stop();
  t.mock.timers.tick(120_000);
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.equal(reads, 1);
});

test('a refresh asked for just as the in-flight read ends joins the read queued after it: never two at once', async () => {
  const store = new GatewayStore();
  let calls = 0;
  const answers: Array<(labels: unknown[]) => void> = [];
  const host = fakeHost(() => [{ id: 'lbl_demo_home', name: '首页' }], threadsOf([]), () => {
    calls++;
    return new Promise((r) => answers.push(r));
  });
  const keeper = new LabelKeeper({ upstream: host.upstream, store, log: silentLog });
  try {
    const first = keeper.refresh();
    const late = first.then(() => keeper.refresh()); // a caller woken by the first read asks again at once
    await tick();
    const queued = keeper.refresh(); // asked while the first runs: one more read after it
    answers[0]!([]);
    await tick(50);
    assert.equal(calls, 2); // the late ask joined the queued read instead of starting its own
    answers[1]!([]);
    await Promise.all([first, queued, late]);
    assert.equal(calls, 2);
  } finally {
    keeper.stop();
  }
});

test('labels reads are single-flight: while one runs, more refreshes send nothing, then exactly one more read after it', async () => {
  const store = new GatewayStore();
  let calls = 0;
  let answerFirst!: (labels: unknown[]) => void;
  const host = fakeHost(() => [{ id: 'lbl_demo_home', name: '首页' }], threadsOf([]), () => {
    calls++;
    return calls === 1 ? new Promise((r) => (answerFirst = r)) : undefined;
  });
  const keeper = new LabelKeeper({ upstream: host.upstream, store, log: silentLog });
  try {
    const first = keeper.refresh();
    await tick();
    const more = [keeper.refresh(), keeper.refresh(), keeper.refresh()];
    await tick(50);
    assert.equal(calls, 1); // nothing more is sent while the first read runs
    answerFirst([]);
    await Promise.all([first, ...more]);
    assert.equal(calls, 2); // the asks made meanwhile share one read that started after the first ended
    assert.deepEqual(store.homeLabelIds, ['lbl_demo_home']); // and that later read is what the store has
    await tick(50);
    assert.equal(calls, 2);
  } finally {
    keeper.stop();
  }
});
