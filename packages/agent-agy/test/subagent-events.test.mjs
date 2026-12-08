import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import plugin from '../src/adapter.mjs';
import { parseAgyStreamJsonLine, summarizeAgyStreamJsonTurn } from '../src/agy-stream-json-parser.mjs';

const nativeSessionId = 'subagent-fixture-session';
const reply = 'The parent has received the launch receipts.';
const refusal = 'tool call denied by pre-tool hook: Clowder AI native guard: tool is not declared';
const recorded = () => readFileSync(new URL('./fixtures/subagent-invocations.ndjson', import.meta.url), 'utf8')
  .trim().split('\n').map(JSON.parse);
const step = (stepIndex, stepType, rest = {}) => ({ event: 'step_update', step_update: {
  conversation_id: nativeSessionId, step_index: stepIndex, step_type: stepType, state: 'DONE', ...rest,
} });
const frames = (steps) => [
  { event: 'init', conversation_id: nativeSessionId, init: { tools: [] } },
  step(235, 'user_input'), ...steps, step(240, 'agent_response', { text_delta: reply }),
  { event: 'result', result: { conversation_id: nativeSessionId, status: 'SUCCESS', response: reply } },
];
const summarize = (steps) => summarizeAgyStreamJsonTurn(frames(steps).map((frame) => parseAgyStreamJsonLine(JSON.stringify(frame))));

async function run(steps) {
  const { actions } = plugin.create().start();
  const context = {
    signal: new AbortController().signal,
    nativeRuntime: {
      prepare: async () => ({ agentFile: 'fixture/agent.md', nativeSessionId }),
      async *run() {
        for (const value of frames(steps)) yield { kind: 'record', value };
        yield { kind: 'exit', code: 0 };
      },
    },
  };
  const session = { sessionId: 'host-fixture', instructions: 'fixture identity', resume: { nativeSessionId } };
  assert.equal((await actions.openSession(session, context)).ok, true);
  return Array.fromAsync(actions.startTurn({ ...session, invocationId: 'one', prompt: 'fixture' }, context));
}

test('AGY 1.5.12 child launches pair the native tool IDs and retain receipts without replacing the parent reply', async () => {
  const steps = recorded();
  steps[0].step_update.text_delta = 'Child-side text excluded from parent output.';
  const turn = summarize(steps);
  assert.equal(turn.outcome, 'ok', turn.diagnosis);
  assert.equal(turn.stepsComplete, true);
  assert.equal(turn.completedResponseStep, 240);
  const events = await run(steps);
  const calls = events.filter(({ type }) => type === 'tool_call');
  const results = events.filter(({ type }) => type === 'tool_result');
  assert.equal(calls.length, 4);
  assert.deepEqual(calls.map(({ callId }) => callId), results.map(({ callId }) => callId));
  for (const [index, call] of calls.entries()) {
    assert.equal(call.name, 'invoke_subagent');
    assert.equal(call.input.subagents[0].initial_prompt, 'Return a short fixture result.');
    assert.equal(results[index].status, 'ok');
    assert.equal(JSON.parse(results[index].output).subagents[0].conversation_id, `subagent-fixture-child-${236 + index}`);
  }
  assert.deepEqual(events.filter(({ type }) => type === 'output'), [{ type: 'output', text: reply }]);
  assert.equal(events.at(-1).outcome, 'completed');
});

test('AGY leaves a still-active launch unconfirmed and fails a sticky malformed receipt', async () => {
  const active = recorded().slice(0, 1);
  assert.equal(summarize(active).stepsComplete, false);
  assert.equal((await run(active)).find(({ type }) => type === 'tool_result').status, 'unknown');
  const invalid = recorded().slice(0, 2);
  invalid[0].step_update.subagent_info = [];
  assert.equal(summarize(invalid).outcome, 'protocol_error');
  const events = await run(invalid);
  assert.equal(events.find(({ type }) => type === 'tool_result').status, 'error');
  assert.equal(events.some(({ type }) => type === 'output'), false);
  assert.equal(events.at(-1).outcome, 'failed');
});

test('AGY sparse terminal launches retain original input, partial launch references and provider failure', async () => {
  const steps = recorded().slice(0, 2);
  const [active, terminal] = steps.map(({ step_update }) => step_update);
  const longPrompt = 'P'.repeat(2025);
  const snapshot = terminal.subagent_info.subagents[0];
  active.subagent_info.subagents[0] = { ...snapshot, initial_prompt: longPrompt };
  terminal.state = 'ERROR';
  delete terminal.subagent_info;
  terminal.tool_info = { output: 'Native diagnostic', error: { message: refusal } };
  const events = await run(steps);
  assert.equal(events.find(({ type }) => type === 'tool_call').input.subagents[0].initial_prompt, longPrompt);
  const result = events.find(({ type }) => type === 'tool_result');
  assert.equal(result.status, 'error');
  assert.match(result.output, /subagent-fixture-child-236/);
  assert.match(result.output, /file:\/\/\/fixture\/subagent-236\/log\.json/);
  assert.match(result.output, /Native diagnostic/);
  assert.ok(result.output.includes(refusal));
  assert.ok(!result.output.includes(longPrompt));

  const refused = recorded().slice(0, 2);
  refused[1].step_update.state = 'ERROR';
  refused[1].step_update.subagent_info = structuredClone(refused[0].step_update.subagent_info);
  refused[1].step_update.tool_info = { error: { message: refusal } };
  assert.equal(summarize(refused).toolCalls[0].output, '');
  assert.equal((await run(refused)).find(({ type }) => type === 'tool_result').output, refusal);
});
