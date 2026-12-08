import assert from 'node:assert/strict';
import { test } from 'node:test';
import plugin from '../src/adapter.mjs';

const nativeId = '7c606b22-27ee-4f43-a580-704e7316403f';

test('Claude Print emits live text and consumes the remaining text of an indexed single-block snapshot', async () => {
  const { actions } = plugin.create().start();
  const turn = { sessionId: 'fixture', invocationId: 'one', instructions: 'Role', prompt: 'Prompt' };
  const record = (value) => ({ kind: 'record', value: { ...value, session_id: nativeId } });
  const stream = (event) => record({ type: 'stream_event', event, parent_tool_use_id: null });
  const snapshot = (id, block) => record({ type: 'assistant', message: { id, content: [block] } });
  let passedPrefix = false;
  const context = {
    signal: AbortSignal.timeout(5_000),
    nativeRuntime: {
      prepare: async () => ({ agentFile: 'G:/fixture-id.md' }),
      async *run() {
        yield record({ type: 'system', subtype: 'init' });
        yield stream({ type: 'message_start', message: { id: 'first' } });
        yield stream({ type: 'content_block_start', index: 0, content_block: { type: 'thinking' } });
        yield stream({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'private' } });
        yield snapshot('first', { type: 'thinking', thinking: 'private' });
        yield stream({ type: 'content_block_stop', index: 0 });
        yield stream({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } });
        yield stream({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'before' } });
        passedPrefix = true;
        yield snapshot('first', { type: 'text', text: 'before one unseen tail' });
        yield stream({ type: 'content_block_stop', index: 1 });
        yield stream({ type: 'content_block_start', index: 2, content_block: { type: 'tool_use' } });
        yield snapshot('first', { type: 'tool_use', id: 'call', name: 'Read' });
        yield snapshot('first', { type: 'tool_use', id: 'call', name: 'Read' });
        yield stream({ type: 'content_block_stop', index: 2 });
        yield stream({ type: 'content_block_start', index: 3, content_block: { type: 'text', text: '' } });
        yield stream({ type: 'content_block_delta', index: 3, delta: { type: 'text_delta', text: ' after' } });
        yield snapshot('first', { type: 'text', text: ' after' });
        yield stream({ type: 'content_block_stop', index: 3 });
        yield stream({ type: 'message_stop' });
        yield record({ type: 'user', message: { content: [
          { type: 'tool_result', tool_use_id: 'unknown' },
          { type: 'tool_result', tool_use_id: 'call' },
          { type: 'tool_result', tool_use_id: 'call' },
        ] } });
        yield stream({ type: 'message_start', message: { id: 'second' } });
        yield stream({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
        yield stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'final' } });
        yield snapshot('second', { type: 'text', text: 'final' });
        yield stream({ type: 'content_block_stop', index: 0 });
        yield stream({ type: 'message_stop' });
        yield record({ type: 'result', subtype: 'success', result: 'final' });
        yield { kind: 'exit', code: 0 };
      },
    },
  };
  assert.equal((await actions.openSession(turn, context)).ok, true);
  const events = actions.startTurn(turn, context);
  assert.deepEqual((await events.next()).value, { type: 'native_bound', nativeSessionId: nativeId });
  assert.deepEqual((await events.next()).value, { type: 'output', text: 'before' });
  assert.equal(passedPrefix, false);
  assert.deepEqual(await Array.fromAsync(events), [
    { type: 'output', text: ' one unseen tail' },
    { type: 'tool_call', callId: 'call', name: 'Read' },
    { type: 'output', text: ' after' },
    { type: 'agent_loop' },
    { type: 'tool_result', callId: 'call', status: 'ok' },
    { type: 'output', text: '\n\nfinal' },
    { type: 'agent_loop' },
    { type: 'done', outcome: 'completed' },
  ]);
});

test('Claude Print projects MCP status, cache tiers and a known failure with no output body', async () => {
  const { actions } = plugin.create().start();
  const turn = { sessionId: 'fixture', invocationId: 'one', instructions: 'Role', prompt: 'Prompt' };
  const context = {
    signal: AbortSignal.timeout(5_000),
    nativeRuntime: {
      prepare: async () => ({ agentFile: 'fixture-role.md' }),
      async *run() {
        yield { kind: 'record', value: {
          type: 'system', subtype: 'init', session_id: nativeId,
          mcp_servers: { waiting: 'pending', ready: { status: 'connected' }, unknown: 'connecting' },
        } };
        yield { kind: 'record', value: {
          type: 'result', subtype: 'error_max_turns',
          usage: {
            input_tokens: 2, cache_read_input_tokens: 164458, cache_creation_input_tokens: 13243,
            cache_creation: { ephemeral_1h_input_tokens: 13243, ephemeral_5m_input_tokens: 0 },
          },
        } };
        yield { kind: 'exit', code: 0 };
      },
    },
  };
  assert.equal((await actions.openSession(turn, context)).ok, true);
  assert.deepEqual(await Array.fromAsync(actions.startTurn(turn, context)), [
    { type: 'native_bound', nativeSessionId: nativeId },
    { type: 'mcp_status', servers: [{ name: 'waiting', status: 'pending' }, { name: 'ready', status: 'connected' }] },
    { type: 'error', code: 'error_max_turns', disposition: 'terminal', message: 'Max turns exceeded' },
    { type: 'done', outcome: 'failed', messageUsage: {
      inputTokens: 177703, cacheReadTokens: 164458, cacheCreationTokens: 13243, cacheCreation1hTokens: 13243,
      cacheCreation5mTokens: 0,
    } },
  ]);
});
