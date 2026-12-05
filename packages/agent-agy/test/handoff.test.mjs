import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import plugin from '../src/adapter.mjs';

const agentName = 'cat-cafe-host-qa-readonly';
const agentFile = join('profile', agentName, 'agent.md');
const initial = {
  event: 'init',
  init: { tools: [], permission_mode: 'request-review' },
};

function result(conversationId, response = 'ok') {
  return {
    event: 'result',
    result: { conversation_id: conversationId, status: 'SUCCESS', response },
  };
}

/**
 * A faithful stand-in for the Host native grant: `prepare` is the only place the
 * Host hands the plugin a verified conversation. It returns the agent handle, and
 * the verified native session ID when (and only when) the Host proved one.
 */
function hostRuntime({ prepareNativeSessionId, launches } = {}) {
  return {
    prepare: async () => ({
      agentFile,
      ...(prepareNativeSessionId === undefined
        ? {}
        : { nativeSessionId: prepareNativeSessionId }),
    }),
    async *run(input) {
      launches.push(input);
      const conversationIndex = input.args.indexOf('--conversation');
      const conversationId =
        conversationIndex === -1 ? 'fresh-conversation' : input.args[conversationIndex + 1];
      for (const value of [initial, result(conversationId)]) {
        yield { kind: 'record', value };
      }
      yield { kind: 'exit', code: 0 };
    },
  };
}

function contextFor(runtime) {
  return { signal: new AbortController().signal, nativeRuntime: runtime };
}

test('adopts the Host-verified conversation even without a resume request', async () => {
  const launches = [];
  const context = contextFor(
    hostRuntime({ prepareNativeSessionId: 'host-created-1', launches }),
  );
  const { actions } = plugin.create().start();
  const session = { sessionId: 'adopted', instructions: 'QA identity', model: 'fixture-model' };

  assert.deepEqual(await actions.openSession(session, context), {
    ok: true,
    binding: { state: 'bound', nativeSessionId: 'host-created-1' },
  });

  const events = await Array.fromAsync(
    actions.startTurn({ ...session, invocationId: 't1', prompt: 'continue' }, context),
  );
  assert.deepEqual(events, [
    { type: 'output', text: 'ok' },
    { type: 'done', outcome: 'completed' },
  ]);
  assert.equal(launches.length, 1);
  assert.equal(launches[0].args[launches[0].args.indexOf('--conversation') + 1], 'host-created-1');
});

test('keeps the requested conversation when the Host proves the same native ID', async () => {
  const launches = [];
  const context = contextFor(
    hostRuntime({ prepareNativeSessionId: 'host-created-1', launches }),
  );
  const { actions } = plugin.create().start();
  const session = {
    sessionId: 'resumed',
    instructions: 'QA identity',
    resume: { nativeSessionId: 'host-created-1' },
  };
  assert.deepEqual(await actions.openSession(session, context), {
    ok: true,
    binding: { state: 'bound', nativeSessionId: 'host-created-1' },
  });
  await Array.fromAsync(
    actions.startTurn({ ...session, invocationId: 't1', prompt: 'continue' }, context),
  );
  assert.equal(launches[0].args[launches[0].args.indexOf('--conversation') + 1], 'host-created-1');
});

test('refuses a Host-projected conversation that disagrees with the resume request', async () => {
  const context = contextFor(hostRuntime({ prepareNativeSessionId: 'other-conversation' }));
  const { actions } = plugin.create().start();
  const session = {
    sessionId: 'mismatch',
    instructions: 'QA identity',
    resume: { nativeSessionId: 'host-created-1' },
  };
  assert.deepEqual(await actions.openSession(session, context), {
    ok: false,
    code: 'resume_unavailable',
    reason: 'Antigravity conversation unavailable',
  });
  await assert.rejects(
    Array.fromAsync(
      actions.startTurn({ ...session, invocationId: 't1', prompt: 'continue' }, context),
    ),
    /Antigravity session unavailable/,
  );
});

test('never starts a new conversation when the Host cannot verify the saved session', async () => {
  const launches = [];
  const context = contextFor(hostRuntime({ launches }));
  const { actions } = plugin.create().start();
  const session = {
    sessionId: 'legacy',
    instructions: 'QA identity',
    resume: { nativeSessionId: 'legacy-unbound' },
  };
  assert.deepEqual(await actions.openSession(session, context), {
    ok: false,
    code: 'resume_unavailable',
    reason: 'Antigravity conversation unavailable',
  });
  await assert.rejects(
    Array.fromAsync(
      actions.startTurn({ ...session, invocationId: 't1', prompt: 'continue' }, context),
    ),
    /Antigravity session unavailable/,
  );
  assert.equal(launches.length, 0);
});

test('refuses a Host-projected native ID that is not a valid conversation key', async () => {
  const context = contextFor(hostRuntime({ prepareNativeSessionId: '../escape' }));
  const { actions } = plugin.create().start();
  assert.deepEqual(
    await actions.openSession(
      { sessionId: 'invalid', instructions: 'QA identity' },
      context,
    ),
    {
      ok: false,
      code: 'resume_unavailable',
      reason: 'Unexpected Antigravity conversation ID',
    },
  );
});

test('a foreign conversation in the stream cannot be adopted as the bound session', async () => {
  const context = contextFor({
    prepare: async () => ({ agentFile, nativeSessionId: 'host-created-1' }),
    async *run() {
      yield { kind: 'record', value: result('foreign-conversation') };
      yield { kind: 'exit', code: 0 };
    },
  });
  const { actions } = plugin.create().start();
  const session = { sessionId: 'foreign', instructions: 'QA identity' };
  assert.equal((await actions.openSession(session, context)).ok, true);
  await assert.rejects(
    Array.fromAsync(
      actions.startTurn({ ...session, invocationId: 't1', prompt: 'continue' }, context),
    ),
    /Unexpected Antigravity native session/,
  );
});
