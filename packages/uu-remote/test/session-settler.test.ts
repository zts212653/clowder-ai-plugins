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
