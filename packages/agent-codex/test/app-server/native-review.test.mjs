import assert from 'node:assert/strict';
import test from 'node:test';
import entry from '../../src/index.mjs';

const sessionId = 'native-session';
const accepted = { kind: 'accepted', reviewThreadId: 'review-thread', turnId: 'review-turn', items: [] };
const item = { id: 'item', kind: 'message', text: 'A scoped finding', completedAt: 42 };
const signal = new AbortController().signal;

async function review(executeControl) {
  const worker = await entry.create().start();
  try {
    return await worker.actions['codex-app-server.review']({ sessionId }, { signal, nativeRuntime: { executeControl } });
  } finally {
    await worker.stop();
  }
}

test('the packaged review action emits running snapshots and uses the last review text as its result', async () => {
  const result = await review(async (scopedSignal, onEvent) => {
    assert.equal(scopedSignal, signal);
    const binding = onEvent(accepted);
    assert.deepEqual(binding, {
      status: 'running', runtimeSessionId: sessionId, reviewThreadId: 'review-thread', turnId: 'review-turn', items: [],
    });
    assert.deepEqual(onEvent({ kind: 'item', item }).items, [item]);
    assert.deepEqual(binding.items, []);
    assert.equal(onEvent({ kind: 'settled', status: 'completed', hasError: false }).status, 'completed');
  });
  assert.deepEqual(result.result, { status: 'completed', summary: item.text });
});

test('the packaged review action maps only known terminal failures and requires an accepted review first', async () => {
  for (const [status, hasError, errorCode] of [
    ['interrupted', true, 'provider_review_interrupted'],
    ['failed', true, 'provider_review_failed'],
    ['failed', false, 'unknown_failure'],
  ]) {
    const result = await review(async (_signal, onEvent) => {
      onEvent(accepted);
      onEvent({ kind: 'settled', status, hasError });
    });
    assert.deepEqual(result.result, { status: 'failed', errorCode });
  }
  await assert.rejects(review(async (_signal, onEvent) => onEvent({ kind: 'item', item })),
    /authoritative_native_review_response_invalid/);
  await assert.rejects(review(undefined), /authoritative_native_review_scope_unavailable/);
});
