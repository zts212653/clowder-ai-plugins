import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import plugin from '../src/adapter.mjs';

const fixtureDir = process.env.CLOWDER_AGY_NATIVE_FIXTURES
  ?? fileURLToPath(new URL('./fixtures/stream-json', import.meta.url));
const nativeSessionId = 'fixture-native-1';
const initial = {
  event: 'init',
  init: { tools: [], permission_mode: 'DEFAULT' },
};
const result = (conversationId, response, denied = []) => ({
  event: 'result',
  result: {
    conversation_id: conversationId,
    status: 'SUCCESS',
    response,
    denied_actions: denied,
  },
});

test('Antigravity qualifies one conversation and resumes through the NDJSON port', async () => {
  const { actions } = plugin.create().start();
  const launches = [];
  const context = {
    signal: new AbortController().signal,
    nativeRuntime: {
      prepare: async ({ resumeNativeSessionId }) => ({
        agentFile: join('profile', 'cat-agent', 'agent.md'),
        nativeSessionId: resumeNativeSessionId,
      }),
      async *run(input) {
        launches.push(input);
        if (input.args.includes('--conversation')) {
          yield { kind: 'record', value: { event: 'result', result: {
            ...result(nativeSessionId, 'fixture continuation').result,
            usage: { input_tokens: 180, output_tokens: 60, total_tokens: 240 },
          } } };
          yield { kind: 'exit', code: 0 };
          return;
        }
        for (const value of [
          initial,
          {
            event: 'step_update',
            step_update: {
              conversation_id: nativeSessionId,
              step_index: 4,
              step_type: 'tool',
              state: 'DONE',
              tool_name: 'read_file',
              tool_info: { parameters: { path: 'notes.txt' }, output: 'fixtures' },
            },
          },
          {
            event: 'step_update',
            step_update: {
              conversation_id: nativeSessionId,
              step_index: 5,
              step_type: 'agent_response',
              state: 'DONE',
              usage: { input_tokens: 23, cache_read_tokens: 7, output_tokens: 4, total_tokens: 34 },
            },
          },
          { event: 'result', result: {
            ...result(nativeSessionId, 'fixture output').result,
            duration_seconds: 1.25,
            num_turns: 2,
          } },
        ])
          yield { kind: 'record', value };
        yield { kind: 'exit', code: 0 };
      },
    },
  };
  const session = {
    sessionId: 'first',
    instructions: 'fixture L0',
    model: 'fixture-model',
  };
  assert.equal((await actions.openSession(session, context)).ok, true);
  const first = await Array.fromAsync(
    actions.startTurn(
      { ...session, invocationId: 'one', prompt: 'hello' },
      context,
    ),
  );
  assert.deepEqual(first, [
    { type: 'native_bound', nativeSessionId },
    { type: 'tool_call', callId: 'agy-step-4', name: 'read_file', input: { path: 'notes.txt' } },
    { type: 'tool_result', callId: 'agy-step-4', status: 'ok', output: 'fixtures' },
    { type: 'output', text: 'fixture output' },
    { type: 'done', outcome: 'completed', messageUsage: {
      inputTokens: 23, cacheReadTokens: 7, outputTokens: 4, totalTokens: 34,
      lastTurnInputTokens: 30, durationMs: 1250, numTurns: 2,
    } },
  ]);
  assert.deepEqual(JSON.parse(launches[0].stdin), {
    event: 'user',
    message: { role: 'user', content: [{ type: 'text', text: 'hello' }] },
  });
  assert.ok(!launches[0].args.includes('--conversation'));
  assert.deepEqual(actions.release({ sessionId: 'first' }), { ok: true });
  const resumed = {
    ...session,
    sessionId: 'resumed',
    resume: { nativeSessionId },
  };
  assert.deepEqual(await actions.openSession(resumed, context), {
    ok: true,
    binding: { state: 'bound', nativeSessionId },
  });
  const continued = await Array.fromAsync(
    actions.startTurn(
      { ...resumed, invocationId: 'two', prompt: 'continue' },
      context,
    ),
  );
  assert.deepEqual(continued.at(-1), { type: 'done', outcome: 'completed' });
  assert.deepEqual(launches[1].args.slice(-2), [
    '--conversation',
    nativeSessionId,
  ]);

  context.nativeRuntime.run = async function* () {
    yield {
      kind: 'record',
      value: result('unrelated-session', 'must not escape'),
    };
  };
  await assert.rejects(
    Array.fromAsync(
      actions.startTurn(
        { ...resumed, invocationId: 'foreign', prompt: 'continue' },
        context,
      ),
    ),
    /Unexpected Antigravity native session/,
  );
});

test('Antigravity reports each completed native checkpoint only once before terminal settlement', async () => {
  const { actions } = plugin.create().start();
  const session = { sessionId: 'compact', instructions: 'fixture L0', resume: { nativeSessionId } };
  const checkpoint = (state, stepIndex) => ({
    event: 'step_update',
    step_update: { conversation_id: nativeSessionId, step_index: stepIndex, step_type: 'checkpoint', state },
  });
  const context = {
    signal: new AbortController().signal,
    nativeRuntime: {
      prepare: async () => ({ agentFile: join('profile', 'cat-agent', 'agent.md'), nativeSessionId }),
      async *run() {
        for (const value of [
          { ...initial, conversation_id: nativeSessionId },
          checkpoint('ACTIVE', 4),
          checkpoint('DONE', 4),
          checkpoint('DONE', 4),
          checkpoint('DONE', 4.5),
          checkpoint('ERROR', 5),
          result(nativeSessionId, 'fixture continuation'),
          checkpoint('DONE', 6),
        ]) yield { kind: 'record', value };
        yield { kind: 'exit', code: 0 };
      },
    },
  };

  assert.equal((await actions.openSession(session, context)).ok, true);
  const events = await Array.fromAsync(
    actions.startTurn({ ...session, invocationId: 'compact-turn', prompt: 'continue' }, context),
  );
  assert.deepEqual(events.filter(({ type }) => type === 'compaction_observed'), [{
    type: 'compaction_observed',
    observation: {
      eventId: `agy-native:${nativeSessionId}:checkpoint:4`,
      runtimeSessionId: nativeSessionId,
      evidenceRef: `agy_native_checkpoint:${nativeSessionId}:4`,
    },
  }]);
});

test('Antigravity binds a fresh init before its first checkpoint and requires init for saved checkpoints', async () => {
  const { actions } = plugin.create().start();
  const checkpoint = {
    event: 'step_update',
    step_update: { conversation_id: nativeSessionId, step_index: 0, step_type: 'checkpoint', state: 'DONE' },
  };
  const context = {
    signal: new AbortController().signal,
    nativeRuntime: {
      prepare: async ({ resumeNativeSessionId }) => ({
        agentFile: join('profile', 'cat-agent', 'agent.md'),
        nativeSessionId: resumeNativeSessionId,
      }),
      async *run({ hostSessionId }) {
        if (hostSessionId === 'fresh')
          yield { kind: 'record', value: { ...initial, conversation_id: nativeSessionId } };
        yield { kind: 'record', value: checkpoint };
        yield { kind: 'record', value: result(nativeSessionId, 'fixture reply') };
        yield { kind: 'exit', code: 0 };
      },
    },
  };
  for (const session of [
    { sessionId: 'fresh', instructions: 'fixture L0' },
    { sessionId: 'saved', instructions: 'fixture L0', resume: { nativeSessionId } },
  ]) {
    assert.equal((await actions.openSession(session, context)).ok, true);
    const events = await Array.fromAsync(actions.startTurn({ ...session, invocationId: 'compact-init', prompt: 'continue' }, context));
    const receipts = events.filter(({ type }) => type === 'native_bound' || type === 'compaction_observed');
    assert.deepEqual(receipts, session.resume ? [] : [
      { type: 'native_bound', nativeSessionId },
      { type: 'compaction_observed', observation: {
        eventId: `agy-native:${nativeSessionId}:checkpoint:0`,
        runtimeSessionId: nativeSessionId,
        evidenceRef: `agy_native_checkpoint:${nativeSessionId}:0`,
      } },
    ]);
  }
});

test('Antigravity rejects two terminal results from the same CLI process', async () => {
  const { actions } = plugin.create().start();
  let launches = 0;
  let streamClosed = false;
  const context = {
    signal: new AbortController().signal,
    nativeRuntime: {
      prepare: async () => ({ agentFile: join('profile', 'cat-agent', 'agent.md') }),
      async *run() {
        launches += 1;
        try {
          yield { kind: 'record', value: { ...initial, conversation_id: nativeSessionId } };
          yield { kind: 'record', value: result(nativeSessionId, 'first terminal response') };
          yield { kind: 'record', value: result(nativeSessionId, 'second terminal response') };
          yield { kind: 'exit', code: 0 };
        } finally {
          streamClosed = true;
        }
      },
    },
  };
  const session = { sessionId: 'duplicate-terminal', instructions: 'fixture L0' };
  assert.equal((await actions.openSession(session, context)).ok, true);
  const observed = await Array.fromAsync(
    actions.startTurn({ ...session, invocationId: 'one', prompt: 'hello' }, context),
  );
  assert.equal(launches, 1);
  assert.equal(streamClosed, true);
  assert.deepEqual(observed, [
    { type: 'native_bound', nativeSessionId },
    { type: 'done', outcome: 'failed', errorCode: 'native_protocol_error' },
  ]);
});

test('Antigravity distinguishes native terminal denial from an individual tool error', async () => {
  const explanation = 'The protected operation was refused; here is what I found.';
  const refusedTool = {
    event: 'step_update',
    step_update: {
      conversation_id: nativeSessionId,
      step_index: 1,
      step_type: 'tool',
      state: 'ERROR',
      tool_name: 'run_command',
      tool_info: { error: { message: 'Protected operation denied' } },
    },
  };
  for (const [denied, response, expectedOutput, outcome, initId] of [
    [[{ action: 'run_command' }], explanation, explanation, 'failed', nativeSessionId],
    [[{ action: 'run_command' }], '', '', 'failed', nativeSessionId],
    [[{ action: 'run_command' }], explanation, '', 'failed', undefined],
    [[], explanation, explanation, 'completed', nativeSessionId],
  ]) {
    const { actions } = plugin.create().start();
    const context = {
      signal: new AbortController().signal,
      nativeRuntime: {
        prepare: async () => ({ agentFile: join('profile', 'cat-agent', 'agent.md') }),
        async *run() {
          for (const value of [
            { ...initial, conversation_id: initId },
            refusedTool,
            result(nativeSessionId, response, denied),
          ]) {
            yield { kind: 'record', value };
          }
          yield { kind: 'exit', code: 0 };
        },
      },
    };
    const session = { sessionId: 'permission-fixture', instructions: 'fixture L0' };
    assert.equal((await actions.openSession(session, context)).ok, true);
    const observed = await Array.fromAsync(
      actions.startTurn({ ...session, invocationId: 'one', prompt: 'hello' }, context),
    );
    assert.deepEqual(observed.at(-1), {
      type: 'done',
      outcome,
      ...(denied.length ? { errorCode: 'native_permission_denied' } : {}),
    });
    assert.deepEqual(
      observed.filter(({ type }) => type === 'output'),
      expectedOutput ? [{ type: 'output', text: expectedOutput }] : [],
    );
    assert.deepEqual(observed.find(({ type }) => type === 'tool_result'), {
      type: 'tool_result', callId: 'agy-step-1', status: 'error', output: 'Protected operation denied',
    });
  }
});

for (const [fixture, outcome, errorCode] of [
  ['resume-turn', 'completed', undefined],
  ['denied-mcp-turn', 'failed', 'native_permission_denied'],
]) {
  test(
    'replays captured native Antigravity output ' + fixture,
    async () => {
      const events = readFileSync(join(fixtureDir, fixture + '.ndjson'), 'utf8')
        .trim()
        .split('\n')
        .map(JSON.parse);
      const { actions } = plugin.create().start();
      const context = {
        signal: new AbortController().signal,
        nativeRuntime: {
          prepare: async () => ({
            agentFile: join('profile', 'cat-agent', 'agent.md'),
          }),
          async *run() {
            for (const value of events) yield { kind: 'record', value };
            yield { kind: 'exit', code: 0 };
          },
        },
      };
      const session = { sessionId: 'replay', instructions: 'fixture L0' };
      assert.equal((await actions.openSession(session, context)).ok, true);
      const observed = await Array.fromAsync(
        actions.startTurn(
          { ...session, invocationId: 'test', prompt: 'hello' },
          context,
        ),
      );
      assert.equal(observed.at(-1).outcome, outcome);
      assert.equal(observed.at(-1).errorCode, errorCode);
      assert.equal(
        observed.some((entry) => entry.type === 'output'),
        outcome === 'completed',
      );
    },
  );
}
