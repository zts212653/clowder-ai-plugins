import assert from 'node:assert/strict';
import test from 'node:test';
import entry from '../../src/index.mjs';

const sessionId = 'native-source';
const signal = new AbortController().signal;

async function invoke(action, responses) {
  const worker = await entry.create().start();
  try {
    return await worker.actions[`codex.${action}`]({ sessionId, carrier: 'app_server', cwd: '/project' }, {
      signal,
      nativeRuntime: {
        async withControlConnection(scopedSignal, run) {
          assert.equal(scopedSignal, signal);
          return run({
            async request(method) {
              const result = responses[method];
              if (result instanceof Error) throw result;
              return result;
            },
          });
        },
      },
    });
  } finally {
    await worker.stop();
  }
}

test('the status action keeps independent availability for all six admitted groups', async () => {
  const { observedAt, ...status } = await invoke('status', {
    'thread/read': { thread: { id: sessionId, status: { type: 'idle' }, canAcceptDirectInput: true } },
    'modelProvider/capabilities/read': { imageGeneration: true, namespaceTools: false, webSearch: true },
    'permissionProfile/list': { data: 123 },
    'account/read': { requiresOpenaiAuth: true, account: { type: 'chatgpt', planType: 'pro' } },
    'account/rateLimits/read': new Error('provider fixture'),
    'thread/list': { data: [{ id: sessionId }, { id: 'another' }], nextCursor: 'more' },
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
  const { observedAt, ...binding } = await invoke('fork', {
    'thread/resume': { thread: { id: sessionId } },
    'thread/fork': { thread: { id: 'native-fork', forkedFromId: sessionId } },
  });
  assert.ok(Number.isFinite(observedAt));
  assert.deepEqual(binding, {
    sourceRuntimeSessionId: sessionId,
    forkedRuntimeSessionId: 'native-fork',
    source: 'codex_app_server',
  });
  await assert.rejects(invoke('fork', {
    'thread/resume': { thread: { id: sessionId } },
    'thread/fork': { thread: { id: 'unverified', forkedFromId: 'wrong-source' } },
  }), /authoritative_native_fork_response_invalid/);
});
