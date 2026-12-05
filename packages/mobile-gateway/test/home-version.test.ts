// Every home and every write answer carries the gateway's run and a version counted within it (protocol
// v1, "Home"): the app keeps the newest home of the current run by version. No clock is involved, so a
// clock that steps back (also across a restart) cannot make a newer home look older. All data is made up.
import assert from 'node:assert/strict';
import test from 'node:test';
import { Presenter } from '../src/model/present.ts';
import { GatewayStore } from '../src/state/store.ts';

const AT = 1_795_960_000_000;

test('homes in one run count up by one, whatever the clock does', () => {
  let now = AT;
  const store = new GatewayStore(() => now);
  const first = new Presenter(store).home();
  now = AT - 60_000; // the clock steps back
  const second = new Presenter(store).home();
  now = AT; // and lands on the same millisecond again
  const third = new Presenter(store).home();
  assert.match(first.run, /^[0-9a-f]{16}$/);
  assert.deepEqual([second.run, third.run], [first.run, first.run]);
  assert.deepEqual([first.version, second.version, third.version], [1, 2, 3]);
});

test('a new gateway start is a new run that counts from 1 again', () => {
  const before = new GatewayStore(() => AT);
  new Presenter(before).home();
  const last = new Presenter(before).home();
  const after = new GatewayStore(() => AT - 3_600_000); // restarted with the clock an hour back
  const first = new Presenter(after).home();
  assert.notEqual(first.run, last.run);
  assert.deepEqual([last.version, first.version], [2, 1]);
});
