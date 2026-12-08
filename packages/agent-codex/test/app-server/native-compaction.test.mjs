import assert from 'node:assert/strict';
import test from 'node:test';
import entry from '../../src/index.mjs';

const sessionId = 'native-thread-1';
const item = { kind: 'compaction', threadId: sessionId, turnId: 'compact-turn-1', itemId: 'compact-item-1' };
const terminal = { kind: 'settled', threadId: sessionId, turnId: item.turnId, status: 'completed' };
const signal = new AbortController().signal;

async function compact(executeControl) {
  const worker = await entry.create().start();
  try {
    return await worker.actions['codex-app-server.compact'](
      { sessionId },
      { nativeRuntime: { executeControl }, signal },
    );
  } finally {
    await worker.stop();
  }
}

test('packaged compact action waits for its exact item and turn in either order', async () => {
  for (const ordered of [[item, terminal], [terminal, item]]) {
    const result = await compact(async (requested, observe) => {
      assert.equal(requested, signal);
      assert.equal(observe({ ...item, threadId: 'other-thread' }), false);
      assert.equal(observe({ ...terminal, turnId: 'other-turn' }), false);
      assert.equal(observe(ordered[0]), false);
      assert.equal(observe(ordered[1]), true);
    });
    assert.deepEqual(result, {
      eventId: 'context-compaction:codex:app_server:native-thread-1:compact-turn-1:compact-item-1',
      runtimeSessionId: sessionId,
      evidenceRef: 'codex_app_server_context_compaction:native-thread-1:compact-turn-1:compact-item-1',
    });
  }
});

test('packaged compact rejects failed, lost or ungranted terminal evidence', async () => {
  await assert.rejects(compact(async (_signal, observe) => {
    assert.equal(observe(item), false);
    assert.equal(observe({ ...terminal, status: 'failed' }), true);
  }), /authoritative_compaction_turn_failed:failed/);
  await assert.rejects(compact(async (_signal, observe) => {
    assert.equal(observe(item), false);
  }), /authoritative_compaction_observation_missing/);
  await assert.rejects(compact(undefined), /authoritative_compaction_scope_unavailable/);
});
