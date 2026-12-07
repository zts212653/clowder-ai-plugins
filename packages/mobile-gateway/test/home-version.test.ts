// Every home and every write answer carries the gateway's run (counted up on every start, see
// run-counter.ts) and a version counted within it (protocol v1, "Home"): the app orders homes by
// (run, version). No clock is involved. All data is made up.
import assert from 'node:assert/strict';
import test from 'node:test';
import { Presenter } from '../src/model/present.ts';
import { GatewayStore } from '../src/state/store.ts';

const AT = 1_795_960_000_000;

test('homes in one run count up by one, whatever the clock does', () => {
  let now = AT;
  const store = new GatewayStore(() => now, 7);
  const first = new Presenter(store).home();
  now = AT - 60_000; // the clock steps back
  const second = new Presenter(store).home();
  now = AT; // and lands on the same millisecond again
  const third = new Presenter(store).home();
  assert.deepEqual([first.run, second.run, third.run], [7, 7, 7]);
  assert.deepEqual([first.version, second.version, third.version], [1, 2, 3]);
});

test('the next run counts from 1 again', () => {
  const before = new GatewayStore(() => AT, 7);
  new Presenter(before).home();
  const last = new Presenter(before).home();
  const after = new GatewayStore(() => AT - 3_600_000, 8); // restarted with the clock an hour back
  const first = new Presenter(after).home();
  assert.deepEqual([last.run, last.version, first.run, first.version], [7, 2, 8, 1]);
});
