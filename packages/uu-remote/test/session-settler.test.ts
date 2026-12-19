import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSessionSettler } from '../runtime/session-settler.js';

test('session settler brings Clowder forward when a UU session starts', async () => {
  let probe = { presence: { uuSessionActive: false }, displays: [] };
  const calls = [];
  const settler = createSessionSettler({
    displayProbe: async () => probe,
    maximizeWindow: async (options) => {
      calls.push(['maximize', options.title]);
      return { maximized: true };
    },
    focusWindow: async (options) => {
      calls.push(['focus', options.title]);
      return { foreground: true };
    },
  });

  await settler.tick();
  assert.deepEqual(calls, [], 'no session means no settle');

  probe = { presence: { uuSessionActive: true }, displays: [] };
  await settler.tick();
  assert.deepEqual(calls, [
    ['maximize', 'Clowder AI'],
    ['focus', 'Clowder AI'],
  ]);

  await settler.tick();
  assert.equal(calls.length, 2, 'an active session that stays active does not steal focus again');

  probe = { presence: { uuSessionActive: false }, displays: [] };
  await settler.tick();
  probe = { presence: { uuSessionActive: true }, displays: [] };
  await settler.tick();
  assert.equal(calls.length, 4, 'a second session start settles again');
});

test('session settler treats an attached GameViewer display as an active session', async () => {
  let probe = { presence: { uuSessionActive: false }, displays: [] };
  const calls = [];
  const settler = createSessionSettler({
    displayProbe: async () => probe,
    maximizeWindow: async () => {
      calls.push('maximize');
      return { maximized: true };
    },
    focusWindow: async () => {
      calls.push('focus');
      return { foreground: true };
    },
  });

  await settler.tick();
  assert.deepEqual(calls, []);

  probe = {
    presence: { uuSessionActive: false },
    displays: [{ attachedToDesktop: true, isGameViewer: true }],
  };
  await settler.tick();
  assert.deepEqual(calls, ['maximize', 'focus']);
});

test('retries an unconfirmed foreground, stops on success and never fights later user switches', async () => {
  let attempts = 0;
  const settler = createSessionSettler({
    displayProbe: async () => ({ presence: { uuSessionActive: true } }),
    maximizeWindow: async () => ({ focused: true, foreground: ++attempts === 2 }),
    focusWindow: async () => ({ focused: true, foreground: false }),
  });
  for (let i = 0; i < 8; i++) await settler.tick();
  assert.equal(attempts, 2);
});

test('late UU display starts a new settle, probe failures and resolution changes do not', async () => {
  let attempts = 0;
  let snapshot = { presence: { uuSessionActive: true }, displays: [] };
  const settler = createSessionSettler({
    displayProbe: async () => snapshot,
    maximizeWindow: async () => { attempts++; return { foreground: true }; },
  });
  await settler.tick();
  const display = { deviceName: 'UU1', attachedToDesktop: true, isGameViewer: true };
  snapshot = { displays: [display] };
  await settler.tick();
  assert.equal(attempts, 2);
  snapshot = { supported: false };
  await settler.tick();
  snapshot = { displays: [{ ...display, orientation: 'portrait' }] };
  await settler.tick();
  assert.equal(attempts, 2);
});

test('locked session defers focus; denied focus has a hard retry limit', async () => {
  let locked = true;
  let attempts = 0;
  const settler = createSessionSettler({
    displayProbe: async () => ({ presence: { uuSessionActive: true, workstationLocked: locked } }),
    maximizeWindow: async () => { attempts++; throw new Error('not ready'); },
  });
  await settler.tick();
  assert.equal(attempts, 0);
  locked = false;
  for (let i = 0; i < 10; i++) await settler.tick();
  assert.equal(attempts, 3);
});

test('does not retry after a long pause or focus after plugin shutdown', async () => {
  let attempts = 0;
  let time = 0;
  const settler = createSessionSettler({
    now: () => time,
    displayProbe: async () => ({ uuRuntime: { muxProcessActive: true } }),
    maximizeWindow: async () => { attempts++; return { foreground: false }; },
  });
  await settler.tick();
  time = 16_000;
  await settler.tick();
  const pending = settler.tick();
  settler.stop();
  await pending;
  assert.equal(attempts, 1);
});
