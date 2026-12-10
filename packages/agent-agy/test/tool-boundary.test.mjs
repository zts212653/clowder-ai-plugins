import assert from 'node:assert/strict';
import { test } from 'node:test';
import plugin from '../src/adapter.mjs';

const nativeSessionId = 'native-tool-fixture';
const canonical = 'mcp:cat-cafe-collab/cat_cafe_hold_ball';
const callId = 'agy-step-1';
const params = {
  ServerName: 'cat-cafe-collab',
  ToolName: 'cat_cafe_hold_ball',
  Arguments: { reason: 'fixture operation' },
};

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
const tool = (name, state, info, index = 1) =>
  step(index, 'tool', { state, tool_name: name, tool_info: info });

async function run(...steps) {
  const { actions } = plugin.create().start();
  const context = {
    signal: AbortSignal.timeout(6_000),
    nativeRuntime: {
      async prepare({ resumeNativeSessionId }) {
        assert.equal(resumeNativeSessionId, nativeSessionId);
        return { agentFile: 'fixture/agent.md', nativeSessionId };
      },
      async *run({ args }) {
        assert.equal(args[args.indexOf('--conversation') + 1], nativeSessionId);
        for (const value of [
          { event: 'init', conversation_id: nativeSessionId },
          step(0, 'user_input'),
          ...steps,
          step(3, 'agent_response', { text_delta: 'reply' }),
          { event: 'result', result: { conversation_id: nativeSessionId, status: 'SUCCESS', response: 'reply' } },
        ]) yield { kind: 'record', value };
        yield { kind: 'exit', code: 0 };
      },
    },
  };
  const session = { sessionId: 'fixture', instructions: 'fixture identity', resume: { nativeSessionId } };
  assert.deepEqual(await actions.openSession(session, context), {
    ok: true, binding: { state: 'bound', nativeSessionId },
  });
  return Array.fromAsync(actions.startTurn({ ...session, invocationId: 'turn', prompt: 'fixture' }, context));
}

test('a sparse MCP completion exposes the exact canonical call and result once', async () => {
  const events = await run(
    tool('call_mcp_tool', 'ACTIVE', { parameters: params }),
    tool('call_mcp_tool', 'ACTIVE'),
    tool('call_mcp_tool', 'DONE', { output: 'fixture result' }),
    tool('call_mcp_tool', 'DONE', { output: 'fixture result' }),
  );
  assert.deepEqual(events, [
    { type: 'tool_call', callId, name: canonical, input: params.Arguments },
    { type: 'tool_result', callId, status: 'ok', output: 'fixture result' },
    { type: 'output', text: 'reply' },
    { type: 'done', outcome: 'completed' },
  ]);
});

test('a late MCP envelope can qualify an originally unresolved call without creating a second ID', async () => {
  const events = await run(
    tool('call_mcp_tool', 'ACTIVE'),
    tool('call_mcp_tool', 'DONE', { parameters: params, output: 'fixture result' }),
  );
  assert.deepEqual(events.filter(({ type }) => type === 'tool_call'), [
    { type: 'tool_call', callId, name: canonical, input: params.Arguments },
  ]);
});

test('a later sparse envelope fills missing arguments without rewriting the known MCP identity', async () => {
  const { Arguments, ...identity } = params;
  const events = await run(
    tool('call_mcp_tool', 'ACTIVE', { parameters: identity }),
    tool('call_mcp_tool', 'DONE', { parameters: { ToolName: params.ToolName, Arguments }, output: 'fixture result' }),
    tool('call_mcp_tool', 'DONE', { parameters: { Arguments: { reason: 'different' } }, output: 'fixture result' }),
  );
  assert.deepEqual(events.filter(({ type }) => type === 'tool_call'), [
    { type: 'tool_call', callId, name: canonical, input: Arguments },
  ]);
});

test('native and MCP renames cannot replace the original tool identity or authorize result success', async (t) => {
  for (const { name, canonicalName, original, conflicting } of [
    {
      name: 'view_file',
      canonicalName: 'view_file',
      original: { parameters: { path: 'fixture.txt' }, error: { message: 'original error' } },
      conflicting: tool('finish', 'DONE', { output: 'wrong tool result' }),
    },
    ...[
      { ...params, ToolName: 'alternate_tool' },
      { ToolName: 'alternate_tool' },
      { ServerName: null },
    ].map((parameters) => ({
      name: 'call_mcp_tool',
      canonicalName: canonical,
      original: { parameters: params, error: { message: 'original error' } },
      conflicting: tool('call_mcp_tool', 'DONE', { parameters, output: 'wrong tool result' }),
    })),
  ]) {
    await t.test(name, async () => {
      const events = await run(
        tool(name, 'ACTIVE', original),
        conflicting,
        tool(name, 'DONE', { parameters: original.parameters, output: 'restored but unproven' }),
      );
      assert.deepEqual(events.filter(({ type }) => type === 'tool_call'), [{
        type: 'tool_call', callId, name: canonicalName, input: original.parameters.Arguments ?? original.parameters,
      }]);
      const results = events.filter(({ type }) => type === 'tool_result');
      assert.equal(results.length, 1);
      assert.equal(results[0].callId, callId);
      assert.equal(results[0].status, 'error');
      assert.match(results[0].output, /original error[\s\S]*identity changed/);
      assert.doesNotMatch(results[0].output, /wrong tool|restored/);
      assert.deepEqual(events.at(-1), { type: 'done', outcome: 'failed' });
    });
  }
});

test('a later conflict cannot change an already completed tool result', async () => {
  const events = await run(
    tool('view_file', 'DONE', { output: 'original receipt' }),
    tool('finish', 'DONE', { output: 'wrong receipt' }),
  );
  assert.deepEqual(events.filter(({ type }) => type === 'tool_result'), [{
    type: 'tool_result', callId, status: 'ok', output: 'original receipt',
  }]);
  assert.deepEqual(events.at(-1), { type: 'done', outcome: 'failed' });
});

test('ordinary tools retain stdout and failure reason together under the same step ID', async () => {
  const events = await run(tool('run_command', 'DONE', {
    output: 'fixture stdout', error: { message: 'fixture failure' },
  }));
  assert.deepEqual(events.find(({ type }) => type === 'tool_result'), {
    type: 'tool_result', callId, status: 'error', output: 'fixture stdout\n\nfixture failure',
  });
  assert.deepEqual(events.at(-1), { type: 'done', outcome: 'completed' });
});
