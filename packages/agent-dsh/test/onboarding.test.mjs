import assert from 'node:assert/strict';
import { test } from 'node:test';
import adapter from '../src/adapter.mjs';

test('detecting a compatible DSH desktop does not establish a configured member', async () => {
  const { actions } = adapter.create().start();
  const signal = new AbortController().signal;
  const installed = { status: 'ready', version: '1.2.3' };
  const result = await actions.detect({}, { signal, nativeRuntime: { inspect: async () => installed } });

  assert.equal(result.status, 'ready');
  assert.equal(result.version, installed.version);
  assert.deepEqual(result.capabilities.carriers, ['acp']);
  assert.equal(result.requiresSetup, true);
  assert.equal(result.configuredModel, undefined);
  const missing = await actions.detect({}, { signal, nativeRuntime: { inspect: async () => ({ status: 'not-installed' }) } });
  assert.equal(missing.status, 'not-installed');
});
