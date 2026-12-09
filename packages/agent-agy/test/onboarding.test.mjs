import assert from 'node:assert/strict';
import { test } from 'node:test';
import adapter from '../src/adapter.mjs';

test('a native version probe does not establish an Antigravity member profile or model', async () => {
  const { actions } = adapter.create().start();
  const signal = new AbortController().signal;
  const state = await actions.detect({}, {
    signal,
    nativeRuntime: {
      inspect(actualSignal) {
        assert.equal(actualSignal, signal);
        return { status: 'ready', version: '1.2.3' };
      },
    },
  });

  assert.equal(state.status, 'ready');
  assert.equal(state.version, '1.2.3');
  assert.deepEqual(state.capabilities.carriers, ['cli', 'acp']);
  assert.equal(state.requiresSetup, true);
  assert.equal(state.requiresExplicitModel, true);
  assert.equal(state.configuredModel, undefined);
});
