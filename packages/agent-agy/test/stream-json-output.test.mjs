import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { replayStreamJson } from './fixtures/replay-stream-json.mjs';
import { parseAgyStreamJsonLine } from '../src/agy-stream-json-parser.mjs';

const nativeSessionId = 'fixture-native-session';
const step = (stepIndex, stepType, fields = {}) => ({
  event: 'step_update',
  step_update: {
    conversation_id: nativeSessionId,
    step_index: stepIndex,
    step_type: stepType,
    state: 'DONE',
    ...fields,
  },
});
const tool = (index, state, info) => step(index, 'tool', { state, tool_name: 'run_command', tool_info: info });
const result = (response, status = 'SUCCESS') => ({
  event: 'result',
  result: { conversation_id: nativeSessionId, response, status },
});

test('parallel tool updates retain separate IDs, original inputs and terminal results', async () => {
  const first = tool(1, 'ACTIVE', { parameters: { CommandLine: 'first' } });
  const second = tool(2, 'DONE', { parameters: { CommandLine: 'second' }, output: 'second output' });
  const done = tool(1, 'DONE', { output: 'first output' });
  const events = await replayStreamJson(nativeSessionId, [
    step(0, 'user_input'), first, first, second, done, done,
    step(3, 'agent_response', { text_delta: 'Final reply.' }), result('Final reply.'),
  ]);
  assert.deepEqual(events, [
    { type: 'tool_call', callId: 'agy-step-1', name: 'run_command', input: { CommandLine: 'first' } },
    { type: 'tool_result', callId: 'agy-step-1', status: 'ok', output: 'first output' },
    { type: 'tool_call', callId: 'agy-step-2', name: 'run_command', input: { CommandLine: 'second' } },
    { type: 'tool_result', callId: 'agy-step-2', status: 'ok', output: 'second output' },
    { type: 'output', text: 'Final reply.' },
    { type: 'done', outcome: 'completed' },
  ]);
});

test('a tool failure retains stdout and its error while later successful tools and final text survive', async () => {
  const events = await replayStreamJson(nativeSessionId, [
    step(0, 'user_input'),
    tool(1, 'DONE', { output: 'first stdout', error: { message: 'first failure' } }),
    step(2, 'agent_response', { text_delta: 'I will retry.' }),
    tool(3, 'DONE', { output: 'success' }),
    step(4, 'agent_response', { text_delta: 'The retry worked.' }),
    result('I will retry. The retry worked.'),
  ]);
  assert.deepEqual(events.filter(({ type }) => type === 'tool_result'), [
    { type: 'tool_result', callId: 'agy-step-1', status: 'error', output: 'first stdout\n\nfirst failure' },
    { type: 'tool_result', callId: 'agy-step-3', status: 'ok', output: 'success' },
  ]);
  assert.deepEqual(events.slice(-2), [
    { type: 'output', text: 'I will retry. The retry worked.' },
    { type: 'done', outcome: 'completed' },
  ]);
});

test('a final snapshot is emitted once and a failed turn never publishes its response', async () => {
  const steps = [step(0, 'user_input'), step(1, 'agent_response', { text_delta: 'Draft' })];
  const completed = await replayStreamJson(nativeSessionId, [...steps, result('Corrected response.')]);
  assert.deepEqual(completed, [{ type: 'output', text: 'Corrected response.' }, { type: 'done', outcome: 'completed' }]);
  const failed = await replayStreamJson(nativeSessionId, [...steps, result('Private failure output.', 'ERROR')]);
  assert.deepEqual(failed, [{ type: 'done', outcome: 'failed' }]);
});

test('the recorded F322 answer and its tool receipt reach the Worker output once', async () => {
  const frames = JSON.parse(readFileSync(new URL('./fixtures/f322-gemini-argon-boundary.json', import.meta.url), 'utf8'));
  const { conversation_id: id, response } = frames.at(-1).result;
  const events = await replayStreamJson(id, frames);
  assert.deepEqual(events.map(({ type }) => type), ['tool_call', 'tool_result', 'output', 'done']);
  assert.equal(events[1].callId, events[0].callId);
  assert.equal(events[2].text, response);
  assert.equal(events[3].outcome, 'completed');
});

test('an unrelated review event does not become a semantic event', () => {
  const source = JSON.stringify({ event: 'review_start', review_mode: 'base_branch', target: 'origin/main' });
  assert.deepEqual(parseAgyStreamJsonLine(source), { kind: 'unknown', event: 'review_start', raw: source });
});
