import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readPlannedOpenCodeHistory } from '../src/history-process.mjs';

test('the Worker history call waits for one admitted process result and retires it', async () => {
  const signal = new AbortController().signal;
  const events = [];
  const result = { sessions: [], limited: false };
  const context = {
    signal,
    nativeRuntime: {
      async openProcess(request, observed) {
        assert.deepEqual(request, { hostSessionId: 'list-request', planId: 'local-history-list' });
        assert.equal(observed, signal);
        return {
          async endInput() { events.push('endInput'); },
          stdout: [Buffer.from(JSON.stringify(result) + '\n')],
          stderr: [],
          exit: [{ code: 0, signal: null }],
          async terminate() { events.push('terminate'); },
        };
      },
    },
  };
  assert.deepEqual(await readPlannedOpenCodeHistory(context, 'list-request', 'local-history-list'), result);
  assert.deepEqual(events, ['endInput', 'terminate']);
});
