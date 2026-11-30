import assert from 'node:assert/strict';
import { test } from 'node:test';
import plugin from '../src/index.mjs';

test('saved ACP opens two distinct Host sessions with one native conversation', async () => {
  const calls = [];
  const nativeSessionId = 'gemini-fixture-907';
  const context = {
    signal: new AbortController().signal,
    nativeRuntime: {
      prepare() {
        assert.fail('must not change the selected ACP carrier');
      },
      acp: {
        async open(input) {
          calls.push([
            'open',
            input.hostSessionId,
            input.resumeNativeSessionId,
          ]);
          assert.equal(input.startup, undefined);
          return { ok: true, nativeSessionId };
        },
        async *prompt({ hostSessionId, prompt }) {
          calls.push(['prompt', hostSessionId, prompt]);
          yield {
            kind: 'update',
            update: {
              sessionId: nativeSessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: prompt + ' acknowledged' },
              },
            },
          };
          yield {
            kind: 'terminal',
            stopReason: 'end_turn',
            finalResponse: true,
          };
        },
        async release(id) {
          calls.push(['release', id]);
        },
      },
    },
  };
  for (const [sessionId, prompt, resume] of [
    ['first', 'sample', undefined],
    ['after-restart', 'continue', { nativeSessionId }],
  ]) {
    const { actions } = plugin.create().start();
    assert.deepEqual(
      await actions.openSession(
        { sessionId, instructions: 'role', resume },
        context,
      ),
      { ok: true, binding: { state: 'bound', nativeSessionId } },
    );
    assert.deepEqual(
      await Array.fromAsync(
        actions.startTurn(
          { sessionId, invocationId: sessionId, prompt },
          context,
        ),
      ),
      [
        { type: 'output', text: prompt + ' acknowledged' },
        { type: 'done', outcome: 'completed' },
      ],
    );
    await actions.release({ sessionId }, context);
  }
  assert.deepEqual(calls, [
    ['open', 'first', undefined],
    ['prompt', 'first', 'sample'],
    ['release', 'first'],
    ['open', 'after-restart', nativeSessionId],
    ['prompt', 'after-restart', 'continue'],
    ['release', 'after-restart'],
  ]);
});

test('saved ACP rejects a different resumed native ID without switching authentication or leaking output', async () => {
  const { actions } = plugin.create().start();
  let released = false;
  const context = {
    signal: new AbortController().signal,
    nativeRuntime: {
      prepare() {
        assert.fail('must not fall back to stream JSON');
      },
      acp: {
        open: async () => ({ ok: true, nativeSessionId: 'other' }),
        release: async () => {
          released = true;
        },
      },
    },
  };
  const opened = await actions.openSession(
    {
      sessionId: 'new-host',
      instructions: 'role',
      resume: { nativeSessionId: 'original' },
    },
    context,
  );
  assert.equal(opened.code, 'resume_unavailable');
  assert.equal(released, true);
});
