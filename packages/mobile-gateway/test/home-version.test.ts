// Every home carries a version that only grows (protocol v1, "Home"): the app keeps the newest home by
// it, so two homes built in the same millisecond, or after the wall clock stepped back, still order.
// All data is made up.
import assert from 'node:assert/strict';
import test from 'node:test';
import { Presenter } from '../src/model/present.ts';
import { GatewayStore } from '../src/state/store.ts';

const AT = 1_795_960_000_000;

test('two homes built in the same millisecond get increasing versions, seeded from the clock in microseconds', () => {
  const store = new GatewayStore(() => AT);
  const first = new Presenter(store).home();
  const second = new Presenter(store).home();
  assert.equal(first.serverTime, second.serverTime); // the same millisecond
  assert.ok(first.version >= AT * 1000, String(first.version));
  assert.ok(second.version > first.version);
  assert.ok(Number.isSafeInteger(second.version));
});

test('a home built after the wall clock stepped back still gets a higher version', () => {
  let now = AT;
  const store = new GatewayStore(() => now);
  const before = new Presenter(store).home();
  now = AT - 5000;
  const after = new Presenter(store).home();
  assert.ok(after.version > before.version);
  now = AT + 1000; // the clock is ahead again: the version follows it
  assert.equal(new Presenter(store).home().version, (AT + 1000) * 1000);
});
