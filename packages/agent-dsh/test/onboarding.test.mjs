import assert from 'node:assert/strict';
import { test } from 'node:test';
import adapter from '../src/adapter.mjs';

test('a ready DSH inspection is usable without demanding extra setup', async () => {
  const { actions } = adapter.create().start();
  const signal = new AbortController().signal;
  const installed = { status: 'ready', version: '1.2.3' };
  const result = await actions.detect({}, { signal, nativeRuntime: { inspect: async () => installed } });

  assert.equal(result.status, 'ready');
  assert.equal(result.version, installed.version);
  assert.deepEqual(result.capabilities.carriers, ['acp']);
  assert.equal(result.requiresSetup, false);
  assert.equal(result.configuredModel, undefined);
  const missing = await actions.detect({}, { signal, nativeRuntime: { inspect: async () => ({ status: 'not-installed' }) } });
  assert.equal(missing.status, 'not-installed');
  assert.equal(missing.requiresSetup, true);
  assert.equal(missing.setupTarget, 'inline');
  assert.ok(missing.setupHint.length > 0);
});
