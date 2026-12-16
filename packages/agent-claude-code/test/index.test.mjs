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

test('the packaged Claude client advertises SDK input capabilities only for the trusted sdk carrier', async () => {
  const { actions, stop } = await bundle.create().start();
  try {
    for (const input of [
      undefined, {}, { initialReadReceipt: true }, { carrier: 'cli' }, { carrier: 'cli', initialReadReceipt: true },
      { carrier: 'unknown' }, { carrier: 'SDK' }, { carrier: '' },
    ]) {
      const description = actions['claude-code.describe'](input);
      assert.equal(description.title, 'Claude Code');
      assert.equal(description.input, undefined, `unexpected input capabilities for ${JSON.stringify(input)}`);
    }
    const sdkInput = { steer: true, readReceipt: true, inspect: true };
    assert.deepEqual(actions['claude-code.describe']({ carrier: 'sdk' }), { title: 'Claude Code', input: sdkInput });
    assert.deepEqual(actions['claude-code.describe']({ carrier: 'sdk', initialReadReceipt: false }), {
      title: 'Claude Code', input: sdkInput,
    });
    assert.deepEqual(actions['claude-code.describe']({ carrier: 'sdk', initialReadReceipt: 'true' }), {
      title: 'Claude Code', input: sdkInput,
    });
    assert.deepEqual(actions['claude-code.describe']({ carrier: 'sdk', initialReadReceipt: true }), {
      title: 'Claude Code', input: { ...sdkInput, initialReadReceipt: true },
    });
  } finally {
    await stop?.();
  }
});
