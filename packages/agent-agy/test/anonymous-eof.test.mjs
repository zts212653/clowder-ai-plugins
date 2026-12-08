import assert from 'node:assert/strict';
import { test } from 'node:test';
import plugin from '../src/adapter.mjs';

const nativeSessionId = 'native-eof-fixture';
const completeReply = 'Checking. Complete reply.';
const eof = 'API error (attempt 1): fixture request failed: EOF';
const step = (index, type, fields = {}) => ({
  event: 'step_update',
  step_update: { conversation_id: nativeSessionId, step_index: index, step_type: type, state: 'DONE', ...fields },
});

function reply() {
  return [
    { event: 'init', conversation_id: nativeSessionId, init: { tools: [] } },
    step(0, 'user_input'),
    step(1, 'agent_response', { text_delta: 'Checking. ' }),
    step(2, 'error_message'),
    step(3, 'unknown', { duration_seconds: 0.2 }),
    step(4, 'agent_response', { text_delta: 'Complete reply.' }),
    {
      event: 'result',
      result: { conversation_id: nativeSessionId, status: 'ERROR', error: eof, response: completeReply },
    },
  ];
}

async function observed(events, code = 0) {
  const { actions } = plugin.create().start();
  const context = {
    signal: new AbortController().signal,
    nativeRuntime: {
      prepare: async () => ({ agentFile: 'fixture/agent.md', nativeSessionId }),
      async *run() {
        for (const value of events) yield { kind: 'record', value };
        yield { kind: 'exit', code };
      },
    },
  };
  const session = { sessionId: 'host-fixture', instructions: 'fixture identity', resume: { nativeSessionId } };
  assert.equal((await actions.openSession(session, context)).ok, true);
  return Array.fromAsync(actions.startTurn({ ...session, invocationId: 'one', prompt: 'hello' }, context));
}

test('AGY delivers the fully associated anonymous EOF reply once with an uncertainty status', async () => {
  const events = reply();
  events.slice(3, -1).forEach(({ step_update }) => {
    step_update.step_index += 1;
  });
  events.splice(3, 0, step(2, 'tool', { state: 'ERROR', tool_name: 'read_file', tool_info: { error: { message: 'fixture' } } }));
  const outcome = await observed(events);
  assert.deepEqual(outcome.filter(({ type }) => type === 'output'), [{ type: 'output', text: completeReply }]);
  assert.deepEqual(outcome.filter(({ type }) => type === 'tool_result'), [
    { type: 'tool_result', callId: 'agy-step-2', status: 'error', output: 'fixture' },
  ]);
  assert.match(outcome.find(({ type }) => type === 'status')?.detail ?? '', /身份未确认/);
  assert.deepEqual(outcome.at(-1), { type: 'done', outcome: 'completed' });
});

for (const [label, mutate, exitCode] of [
  ['401 wrapped in an attempt error', (events) => { events.at(-1).result.error = 'API error (attempt 1): 401 UNAUTHENTICATED: EOF'; }],
  ['permission failure wrapped in an attempt error', (events) => { events.at(-1).result.error = 'API error (attempt 1): 403 PERMISSION_DENIED: EOF'; }],
  ['upstream content policy', (events) => { events.at(-1).result.error = 'API error (attempt 1): Your previous response was blocked by content safety filters: EOF'; }],
  ['explicitly denied operation', (events) => { events.at(-1).result.denied_actions = [{ action: 'run_command' }]; }],
  ['an incomplete final step', (events) => { events.at(-2).step_update.state = 'ACTIVE'; }],
  ['a different result response', (events) => { events.at(-1).result.response += ' extra'; }],
  ['no associated result response', (events) => { delete events.at(-1).result.response; }],
  ['no terminal conversation', (events) => { delete events.at(-1).result.conversation_id; }],
  ['more than one terminal frame', (events) => { events.splice(-1, 0, structuredClone(events.at(-1))); }],
  ['reply split across result frames', (events) => { const terminal = events.pop(); events.splice(-1, 0, terminal); }],
  ['no verified init frame', (events) => { events.shift(); }],
  ['a different init session', (events) => { events[0].conversation_id = 'another-session'; }],
  ['a nonzero transport exit', () => {}, 1],
]) {
  test(`AGY does not recover ${label}`, async () => {
    const events = reply();
    mutate(events);
    const outcome = await observed(events, exitCode);
    assert.equal(outcome.some(({ type }) => type === 'output' || type === 'status'), false);
    assert.equal(outcome.at(-1).outcome, 'failed');
  });
}

test('AGY refuses foreign conversation evidence before releasing any reply', async () => {
  const events = reply();
  events[4].step_update.conversation_id = 'foreign-session';
  await assert.rejects(observed(events), /Unexpected Antigravity native session/);
});
