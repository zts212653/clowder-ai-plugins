import assert from 'node:assert/strict';
import test from 'node:test';
import entry from '../../src/index.mjs';

const sessionId = 'native-source';
const signal = new AbortController().signal;

async function invoke(action, evidence) {
  const worker = await entry.create().start();
  try {
    return await worker.actions[`codex-app-server.${action}`]({ sessionId }, {
      signal,
      nativeRuntime: {
        async executeControl(...args) {
          assert.deepEqual(args, [signal]);
          return evidence;
        },
      },
    });
  } finally {
    await worker.stop();
  }
}

test('the status action keeps independent availability for all six admitted groups', async () => {
  const { observedAt, ...status } = await invoke('status', {
    thread: { status: 'idle', canAcceptDirectInput: true },
    capabilities: { imageGeneration: true, namespaceTools: false, webSearch: true },
    permissionProfiles: 'invalid_response',
    account: { authenticated: true, kind: 'chatgpt', plan: 'pro' },
    rateLimits: 'provider_request_failed',
    nativeThreadList: { count: 2, boundThreadPresent: true, hasMore: true },
  });
  assert.ok(Number.isFinite(observedAt));
  assert.deepEqual(status, {
    runtimeSessionId: sessionId,
    source: 'codex_app_server',
    thread: { availability: 'available', status: 'idle', canAcceptDirectInput: true },
    capabilities: { availability: 'available', imageGeneration: true, namespaceTools: false, webSearch: true },
    permissionProfiles: { availability: 'unavailable', reason: 'invalid_response' },
    account: { availability: 'available', authenticated: true, kind: 'chatgpt', plan: 'pro' },
    rateLimits: { availability: 'unavailable', reason: 'provider_request_failed' },
    nativeThreadList: { availability: 'available', count: 2, boundThreadPresent: true, hasMore: true },
  });
});

test('the fork action returns only the authorized minted fork binding', async () => {
  const { observedAt, ...binding } = await invoke('fork', 'native-fork');
  assert.ok(Number.isFinite(observedAt));
  assert.deepEqual(binding, {
    sourceRuntimeSessionId: sessionId,
    forkedRuntimeSessionId: 'native-fork',
    source: 'codex_app_server',
  });
  await assert.rejects(invoke('fork', { id: 'unverified' }), /authoritative_native_fork_response_invalid/);
});
