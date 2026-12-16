import assert from 'node:assert/strict';
import { test } from 'node:test';
import adapter from '../src/adapter.mjs';

test('a ready Antigravity inspection does not force an extra setup step', async () => {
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
  assert.deepEqual(state.capabilities.carriers, ['acp', 'cli']);
  assert.equal(state.defaultCarrier, 'acp');
  assert.deepEqual(state.supportedCarriers, ['acp', 'cli']);
  assert.deepEqual(state.supportsNativeTool, { acp: true, cli: true });
  assert.equal(state.onboardingEligible, true);
  assert.equal(state.requiresSetup, false);
  assert.equal(state.requiresExplicitModel, undefined);
  assert.equal(state.configuredModel, undefined);

  const missing = await actions.detect({}, { signal, nativeRuntime: { inspect: async () => ({ status: 'not-installed' }) } });
  assert.equal(missing.onboardingEligible, false);
  assert.equal(missing.requiresSetup, true);
  assert.equal(missing.setupTarget, 'inline');
});
