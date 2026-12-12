import assert from 'node:assert/strict';
import test from 'node:test';
import entry from '../../src/index.mjs';

const sessionId = 'native-session';
const reviewThreadId = 'review-thread';
const turnId = 'review-turn';
const accepted = { reviewThreadId, turn: { id: turnId, status: 'inProgress', items: [] } };
const item = { id: 'item', kind: 'message', text: 'A scoped finding', completedAt: 42 };
const signal = new AbortController().signal;

async function review(events, update, response = accepted) {
  const worker = await entry.create().start();
  try {
    return await worker.actions['codex.review']({
      sessionId, carrier: 'app_server', request: { target: { kind: 'uncommitted_changes' }, delivery: 'detached' },
    }, { signal, nativeRuntime: events && {
      async withControlConnection(scopedSignal, run, notify) {
        assert.equal(scopedSignal, signal);
        return run({
          publishReview: update,
          async request(method, params) {
            if (method === 'thread/resume') return { thread: { id: sessionId } };
            assert.equal(method, 'review/start');
            assert.deepEqual(params, { threadId: sessionId, target: { type: 'uncommittedChanges' }, delivery: 'detached' });
            events.forEach(notify);
            return response;
          },
        });
      },
    } });
  } finally {
    await worker.stop();
  }
}
const settled = (status, error) => ({ method: 'turn/completed', params: {
  threadId: reviewThreadId, turn: { id: turnId, status, error },
} });

test('the packaged review action emits running snapshots and uses the last review text as its result', async () => {
  const updates = [];
  const result = await review([
    { method: 'item/completed', params: {
      threadId: reviewThreadId, turnId, completedAtMs: item.completedAt,
      item: { id: item.id, type: 'agentMessage', text: item.text },
    } },
    settled('completed'),
  ], (update) => updates.push(update));
  assert.deepEqual(updates, [
    { status: 'running', runtimeSessionId: sessionId, reviewThreadId, turnId, items: [item] },
    result,
  ]);
  assert.deepEqual(result.result, { status: 'completed', summary: item.text });
});

test('the packaged review action maps only known terminal failures and requires an accepted review first', async () => {
  for (const [status, error, errorCode] of [
    ['interrupted', { message: 'private' }, 'provider_review_interrupted'],
    ['failed', { message: 'private' }, 'provider_review_failed'],
    ['failed', undefined, 'unknown_failure'],
  ]) {
    const result = await review([settled(status, error)]);
    assert.deepEqual(result.result, { status: 'failed', errorCode });
  }
  await assert.rejects(review([settled('completed')], undefined, {}), /authoritative_native_review_response_invalid/);
  await assert.rejects(review(undefined), /authoritative_native_review_scope_unavailable/);
});
