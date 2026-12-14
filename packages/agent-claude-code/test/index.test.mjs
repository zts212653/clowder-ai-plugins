import assert from 'node:assert/strict';
import { test } from 'node:test';
import bundle from '../src/index.mjs';

test('the single Claude client exposes one title and routes the sdk carrier internally', async () => {
  const { actions, stop } = await bundle.create().start();
  const signal = new AbortController().signal;
  try {
    assert.equal(actions['claude-code.describe']().title, 'Claude Code');
    const opened = await actions['claude-code.openSession'](
      { sessionId: 'host-session', carrier: 'sdk', instructions: 'identity' },
      { signal, nativeRuntime: {} },
    );
    assert.equal(opened.ok, true);
    const events = await Array.fromAsync(actions['claude-code.startTurn'](
      { sessionId: 'host-session', invocationId: 'turn-1', prompt: 'hello' },
      { signal, nativeRuntime: {} },
    ));
    assert.deepEqual(events, [{ type: 'done', outcome: 'failed', errorCode: 'claude_sdk_session_unavailable' }]);
  } finally {
    await stop?.();
  }
});
