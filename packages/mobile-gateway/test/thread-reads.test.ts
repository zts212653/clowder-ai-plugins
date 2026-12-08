// Thread data from the host is as of when the host served it. Data that was in flight while a write for
// that thread landed may be older than the write: it is not applied, and the thread is read again; that
// read starts after the write, so it is newer, and it is taken under the same rule. All data is made up.
import assert from 'node:assert/strict';
import test from 'node:test';
import { GatewayStore } from '../src/state/store.ts';
import { readThreadInto, takeThreadAnswer } from '../src/state/thread-reads.ts';
import { UpstreamError, type UpstreamClient } from '../src/upstream/http.ts';

const A = 'thread_demo_a';

/** A host whose answers for thread A are given in turn; `during(n)` runs while read n is in flight. */
function host(answers: Array<{ labels: string[] } | null>, during: (n: number) => void = () => {}) {
  let reads = 0;
  const upstream = {
    async json(method: string, path: string) {
      if (method !== 'GET' || path !== `/api/threads/${A}`) throw new Error(`unexpected ${method} ${path}`);
      const n = ++reads;
      await new Promise((r) => setTimeout(r, 5));
      during(n);
      const answer = answers[n - 1];
      if (answer === null) throw new UpstreamError(404, { error: 'Thread not found' }, 'not found');
      return { id: A, title: '示例', ...answer };
    },
  } as unknown as UpstreamClient;
  return { upstream, reads: () => reads };
}

test('a read that overlaps a write is read again, as often as writes keep landing, then applies', async () => {
  const store = new GatewayStore();
  store.upsertThread({ id: A, labels: ['lbl_demo_start'] });
  // While read 1 and read 2 are in flight, a write for A lands each time.
  const h = host([{ labels: ['lbl_demo_r1'] }, { labels: ['lbl_demo_r2'] }, { labels: ['lbl_demo_r3'] }], (n) => {
    if (n <= 2) store.upsertThread({ id: A, labels: [`lbl_demo_w${n}`] });
  });
  const thread = await readThreadInto(store, h.upstream, A);
  assert.equal(h.reads(), 3);
  assert.deepEqual([thread?.labels, store.threads.get(A)?.labels], [['lbl_demo_r3'], ['lbl_demo_r3']]);
});

test('a read with no write meanwhile applies at once; a thread the host does not have is forgotten', async () => {
  const store = new GatewayStore();
  store.upsertThread({ id: A, labels: [] });
  const found = host([{ labels: ['lbl_demo_x'] }]);
  assert.deepEqual((await readThreadInto(store, found.upstream, A))?.labels, ['lbl_demo_x']);
  assert.equal(found.reads(), 1);
  const gone = host([null]);
  assert.equal(await readThreadInto(store, gone.upstream, A), null);
  assert.equal(store.threads.has(A), false);
});

test('a full list counts as a write for each thread it applies: an older single read in flight across it is not applied', () => {
  const store = new GatewayStore();
  store.setThreads([{ id: A, labels: ['lbl_demo_old'] }]);
  const singleRead = store.threadsMark(); // a read of A is sent here …
  store.setThreads([{ id: A, labels: ['lbl_demo_list'] }]); // … the full list lands first …
  assert.equal(store.upsertThread({ id: A, labels: ['lbl_demo_old'] }, singleRead), false); // … the older read is not applied
  assert.deepEqual(store.threads.get(A)?.labels, ['lbl_demo_list']);
  // A list read sent before a write lands after it: that thread is left out, to be read again.
  const listRead = store.threadsMark();
  store.upsertThread({ id: A, labels: ['lbl_demo_written'] });
  assert.deepEqual(store.setThreads([{ id: A, labels: ['lbl_demo_list'] }], listRead), [A]);
  assert.deepEqual(store.threads.get(A)?.labels, ['lbl_demo_written']);
});

test('a write\'s answer that overlapped another write for the thread is not applied: the thread is read again', async () => {
  const store = new GatewayStore();
  store.upsertThread({ id: A, labels: [] });
  const sent = store.threadsMark(); // the write is sent …
  store.upsertThread({ id: A, labels: ['lbl_demo_other'] }); // … another answer for A lands first
  const h = host([{ labels: ['lbl_demo_now'] }]);
  await takeThreadAnswer(store, h.upstream, { id: A, labels: ['lbl_demo_answer'] }, sent);
  assert.deepEqual([h.reads(), store.threads.get(A)?.labels], [1, ['lbl_demo_now']]);
  const quiet = store.threadsMark();
  await takeThreadAnswer(store, h.upstream, { id: A, labels: ['lbl_demo_answer'] }, quiet); // nothing landed: taken as is
  assert.deepEqual([h.reads(), store.threads.get(A)?.labels], [1, ['lbl_demo_answer']]);
});

test('single-flight: asks while a run is going share one more run after it, and wait for it', async () => {
  const { SingleFlight } = await import('../src/state/schedule.ts');
  let runs = 0;
  let finishFirst!: () => void;
  const flight = new SingleFlight(async () => {
    runs++;
    if (runs === 1) await new Promise<void>((r) => (finishFirst = r));
  });
  const first = flight.run();
  const more = [flight.run(), flight.run()];
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(runs, 1);
  finishFirst();
  await Promise.all([first, ...more]);
  assert.equal(runs, 2);
  await flight.run(); // nothing running: starts at once
  assert.equal(runs, 3);
});
