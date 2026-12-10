import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { replayStreamJson } from './fixtures/replay-stream-json.mjs';
import {
  parseAgyStreamJsonLine,
  summarizeAgyStreamJsonTurn,
} from '../src/agy-stream-json-parser.mjs';

const sessionId = 'subagent-fixture-session';
const recorded = () =>
  readFileSync(new URL('./fixtures/subagent-invocations.ndjson', import.meta.url), 'utf8')
    .trim()
    .split('\n')
    .map(JSON.parse);
const parentReply = 'The parent has received the launch receipts.';
const turnEvents = (events) => [
  {
    event: 'step_update',
    step_update: { conversation_id: sessionId, step_index: 235, step_type: 'user_input', state: 'DONE' },
  },
  ...events,
  {
    event: 'step_update',
    step_update: {
      conversation_id: sessionId,
      step_index: 240,
      step_type: 'agent_response',
      state: 'DONE',
      text_delta: parentReply,
    },
  },
  { event: 'result', result: { conversation_id: sessionId, status: 'SUCCESS', response: parentReply, num_turns: 1 } },
];
const summarize = (events) => summarizeAgyStreamJsonTurn(turnEvents(events).map((raw) => parseAgyStreamJsonLine(JSON.stringify(raw))));

test('recorded AGY 1.5.12 subagent launches retain tool identities and child launch receipts', async () => {
  const turn = summarize(recorded());
  assert.equal(turn.outcome, 'ok', turn.diagnosis);
  assert.equal(turn.stepsComplete, true);
  assert.equal(turn.completedResponseStep, 240);
  assert.equal(turn.toolCalls.length, 4);
  for (const call of turn.toolCalls) {
    assert.equal(call.toolName, 'invoke_subagent');
    assert.equal(call.state, 'DONE');
    assert.equal(call.parameters.subagents[0].initial_prompt, 'Return a short fixture result.');
    assert.equal(JSON.parse(call.output).subagents[0].conversation_id, `subagent-fixture-child-${call.stepIndex}`);
  }
  const live = await liveMessages(recorded());
  const expectedToolIds = turn.toolCalls.map((call) => `agy-step-${call.stepIndex}`);
  assert.deepEqual(
    live.filter((m) => m.type === 'tool_call').map((m) => m.callId),
    expectedToolIds,
  );
  assert.deepEqual(
    live.filter((m) => m.type === 'tool_result' && m.status === 'ok').map((m) => m.callId),
    expectedToolIds,
  );
  assert.deepEqual(live.filter((m) => m.type === 'output').map(({ text }) => text), [parentReply], 'child prompts are not parent response deltas');
});

test('a started subagent without DONE is retained as an unfinished operation', async () => {
  const events = recorded().filter((e) => e.step_update.state === 'ACTIVE');
  const turn = summarize(events);
  assert.equal(turn.outcome, 'ok', 'the parent may deliver a useful response');
  assert.equal(turn.stepsComplete, false);
  assert.ok(turn.toolCalls.every((call) => call.state === 'ACTIVE'));
  const live = await liveMessages(events);
  assert.equal(live.filter((m) => m.type === 'tool_call').length, 4);
  assert.ok(live.filter((m) => m.type === 'tool_result').every(({ status }) => status === 'unknown'));
});

test('a failed subagent launch preserves error evidence in batch and live consumers', async () => {
  const events = recorded().slice(0, 2);
  const done = events[1].step_update;
  done.state = 'ERROR';
  done.tool_info = { error: { message: 'Subagent launch failed' } };
  const turn = summarize(events);
  assert.equal(turn.toolCalls[0].state, 'ERROR');
  assert.match(turn.toolCalls[0].errorMessage, /launch failed/);
  const live = await liveMessages(events);
  assert.equal(live.find((m) => m.type === 'tool_result').status, 'error');
});

test('subagent text is not rendered as the parent reply and conventional errors remain visible', async () => {
  const events = recorded().slice(0, 2);
  events[0].step_update.text_delta = 'Child-side text is not the parent reply.';
  events[1].step_update.tool_info = { error: { message: 'Launch receipt contains a failure' } };
  const live = await liveMessages(events);
  assert.deepEqual(live.filter((m) => m.type === 'output').map(({ text }) => text), [parentReply]);
  assert.equal(live.find((m) => m.type === 'tool_result').status, 'error');
  assert.match(summarize(events).toolCalls[0].errorMessage, /contains a failure/);
});

test('a later valid receipt cannot erase earlier malformed launch evidence', async () => {
  const events = recorded().slice(0, 2);
  events[0].step_update.subagent_info = [];
  const turn = summarize(events);
  assert.equal(turn.outcome, 'protocol_error');
  const live = await liveMessages(events);
  assert.equal(live.find((m) => m.type === 'tool_result').status, 'error');
});

test('malformed or unrecognized subagent evidence is never promoted to confirmed success', async () => {
  const mutations = [
    [
      'explicit null info',
      (s) => {
        s.subagent_info = null;
      },
    ],
    [
      'unreadable info',
      (s) => {
        s.subagent_info = 'unreadable';
      },
    ],
    [
      'unreadable children',
      (s) => {
        s.subagent_info.subagents = {};
      },
    ],
    [
      'empty children',
      (s) => {
        s.subagent_info.subagents = [];
      },
    ],
    [
      'unreadable child',
      (s) => {
        s.subagent_info.subagents = [null];
      },
    ],
    [
      'unreadable task identity',
      (s) => {
        s.subagent_info.subagents[0].type_name = 7;
      },
    ],
    [
      'unreadable role',
      (s) => {
        s.subagent_info.subagents[0].role = null;
      },
    ],
    [
      'unreadable prompt',
      (s) => {
        s.subagent_info.subagents[0].initial_prompt = {};
      },
    ],
    [
      'unreadable launch receipt',
      (s) => {
        s.subagent_info.subagents[0].conversation_id = '';
      },
    ],
    [
      'unreadable workspace list',
      (s) => {
        s.subagent_info.subagents[0].workspace_uris = [7];
      },
    ],
    [
      'unreadable log URI',
      (s) => {
        s.subagent_info.subagents[0].log_uri = {};
      },
    ],
    [
      'unrecognized operation',
      (s) => {
        s.tool_name = 'future_subagent_operation';
      },
    ],
    [
      'unknown lifecycle state',
      (s) => {
        s.state = 'CANCELLED';
      },
    ],
    [
      'changed owner',
      (s) => {
        s.conversation_id = 'different-parent';
      },
    ],
  ];
  for (const [label, mutate] of mutations) {
    const events = recorded().slice(0, 2);
    mutate(events[1].step_update);
    const turn = summarize(events);
    assert.equal(turn.outcome, 'protocol_error', label);
    assert.equal(turn.stepsComplete, false, label);
    if (label === 'changed owner') {
      await assert.rejects(liveMessages(events), /Unexpected Antigravity native session/);
      continue;
    }
    const live = await liveMessages(events);
    assert.ok(!live.some((m) => m.type === 'tool_result' && m.status === 'ok'), label);
  }
});

const guardRefusal = 'tool call denied by pre-tool hook: Clowder AI native guard: tool is not declared';
const liveMessages = (events) => replayStreamJson(sessionId, turnEvents(events));

for (const state of ['DONE', 'ERROR']) {
  for (const receipt of [false, true]) {
    test(`sparse subagent ${state} with ${receipt ? 'references only' : 'no repeated info'} preserves the request`, async () => {
      const events = recorded().slice(0, 2);
      const terminal = events[1].step_update;
      terminal.state = state;
      if (receipt) {
        terminal.subagent_info = { subagents: [{ conversation_id: 'sparse-child-reference' }] };
      } else {
        delete terminal.subagent_info;
      }
      if (state === 'ERROR') terminal.tool_info = { error: { message: guardRefusal } };
      const turn = summarize(events);
      assert.equal(turn.outcome, 'ok', turn.diagnosis);
      assert.equal(turn.toolCalls[0].parameters.subagents[0].initial_prompt, 'Return a short fixture result.');
      assert.equal(turn.toolCalls[0].output.includes('sparse-child-reference'), receipt);
      if (!receipt) assert.equal(turn.toolCalls[0].output, '', 'missing info must not invent a launch receipt');
      const result = await (await liveMessages(events)).find((m) => m.type === 'tool_result');
      assert.equal(result.status, state === 'DONE' ? 'ok' : 'error');
      assert.equal((result.output ?? '').includes('sparse-child-reference'), receipt);
      if (state === 'ERROR') assert.ok(result.output.includes(guardRefusal));
    });
  }
}

for (const output of [undefined, '', 'Additional native diagnostic']) {
  test(`partial launch ERROR keeps references with generic output ${JSON.stringify(output)}`, async () => {
    const events = recorded().slice(0, 2);
    events[1].step_update.state = 'ERROR';
    events[1].step_update.tool_info = { error: { message: guardRefusal }, ...(output === undefined ? {} : { output }) };
    const turn = summarize(events);
    assert.equal(turn.outcome, 'ok', turn.diagnosis);
    assert.ok(turn.toolCalls[0].output.includes('subagent-fixture-child-236'));
    const result = await (await liveMessages(events)).find((m) => m.type === 'tool_result');
    assert.equal(result.status, 'error');
    assert.ok(result.output.includes('subagent-fixture-child-236'));
    assert.ok(result.output.includes('file:///fixture/subagent-236/log.json'));
    assert.ok(result.output.includes('file:///fixture/workspace-0'));
    assert.ok(result.output.includes(guardRefusal));
    if (output) assert.ok(result.output.includes(output));
  });
}

test('request-only hook refusal retains its error without inventing a child launch receipt', async () => {
  const events = recorded().slice(0, 2);
  events[1].step_update.state = 'ERROR';
  events[1].step_update.subagent_info = structuredClone(events[0].step_update.subagent_info);
  events[1].step_update.tool_info = { error: { message: guardRefusal } };
  const turn = summarize(events);
  assert.equal(turn.outcome, 'ok', turn.diagnosis);
  assert.equal(turn.toolCalls[0].output, '');
  const [request, result] = await liveMessages(events);
  assert.equal(request.name, 'invoke_subagent');
  assert.equal(result.callId, request.callId);
  assert.equal(result.status, 'error');
  assert.equal(result.output, guardRefusal);
});

test('DONE with empty generic output retains the actual launch receipt', async () => {
  const events = recorded().slice(0, 2);
  events[1].step_update.tool_info = { output: '' };
  assert.ok(summarize(events).toolCalls[0].output.includes('subagent-fixture-child-236'));
  const result = await (await liveMessages(events)).find((m) => m.type === 'tool_result');
  assert.equal(result.status, 'ok');
  assert.ok(result.output.includes('subagent-fixture-child-236'));
});

test('generic output and invalid evidence cannot hide or certify a launch receipt', async () => {
  const events = recorded().slice(0, 2);
  events[1].step_update.tool_info = { output: 'A separate native diagnostic' };
  const call = summarize(events).toolCalls[0];
  assert.ok(call.output.includes('subagent-fixture-child-236'));
  assert.ok(call.output.includes('A separate native diagnostic'));
  events[1].step_update.tool_info.output = { unreadable: true };
  assert.equal(summarize(events).outcome, 'protocol_error');
  assert.equal((await liveMessages(events)).find((m) => m.type === 'tool_result').status, 'error');
});

for (const output of [undefined, '', 'Diagnostic after the launch']) {
  test(`a receipt before sparse ERROR survives later generic output ${JSON.stringify(output)}`, async () => {
    const events = recorded().slice(0, 2);
    events[0].step_update.subagent_info = structuredClone(events[1].step_update.subagent_info);
    events[1].step_update.state = 'ERROR';
    delete events[1].step_update.subagent_info;
    events[1].step_update.tool_info = { error: { message: guardRefusal }, ...(output === undefined ? {} : { output }) };
    assert.ok(summarize(events).toolCalls[0].output.includes('subagent-fixture-child-236'));
    const result = await (await liveMessages(events)).find((m) => m.type === 'tool_result');
    assert.equal(result.status, 'error');
    assert.ok(result.output.includes('subagent-fixture-child-236'));
  });
}

test('long requests stay in input while stored live and terminal results retain child references', async () => {
  const events = recorded().slice(0, 2);
  const prompt = 'P'.repeat(2025);
  for (const event of events) event.step_update.subagent_info.subagents[0].initial_prompt = prompt;
  const [request, result] = await liveMessages(events);
  assert.equal(request.input.subagents[0].initial_prompt, prompt);
  assert.equal(result.callId, request.callId);
  assert.ok(result.output.includes('subagent-fixture-child-236'));
  assert.ok(result.output.includes('file:///fixture/subagent-236/log.json'));
  assert.ok(!result.output.includes(prompt), 'a launch receipt must not repeat the request payload');
});

test('a terminal-only snapshot keeps its complete request in tool input', async () => {
  const events = recorded().slice(1, 2);
  const prompt = 'T'.repeat(2025);
  events[0].step_update.subagent_info.subagents[0].initial_prompt = prompt;
  assert.equal(summarize(events).toolCalls[0].parameters.subagents?.[0]?.initial_prompt, prompt);
  const [request, result] = await liveMessages(events);
  assert.equal(request.input.subagents[0].initial_prompt, prompt);
  assert.ok(result.output.includes('subagent-fixture-child-236'));
});
