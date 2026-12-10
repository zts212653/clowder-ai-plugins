// Stream-json protocol fixture. It never opens a profile, reads auth, or calls a model.
const readline = require('node:readline');

const nativeId = '6bc154f6-d6ed-4ad9-9dbe-3a5fc96712ee';
const send = (event) => process.stdout.write(JSON.stringify({ ...event, session_id: nativeId }) + '\n');
const mode = process.env.CLOWDER_FIXTURE_MODE;

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const event = JSON.parse(line);
  if (event.type === 'control_request') {
    send({ type: 'control_response', response: {
      subtype: 'success', request_id: event.request_id,
      response: { commands: [], models: [], account: {}, output_style: 'default' },
    } });
  }
  if (event.type !== 'user') return;
  const plan = ['wrong-mode', 'read-only', 'compact', 'compact-no-manual'].includes(mode);
  send({ type: 'system', subtype: 'init', model: 'fixture',
    permissionMode: plan ? 'plan' : 'bypassPermissions',
    apiKeySource: mode === 'wrong-auth' ? 'ANTHROPIC_API_KEY' : 'none',
    mcp_servers: [{ name: 'cat-cafe', status: mode === 'no-mcp' ? 'failed' : 'connected' }],
    tools: plan ? [] : ['mcp__cat-cafe__read_fixture'] });
  send({ type: 'system', subtype: 'session_state_changed', state: 'running' });
  if (mode.startsWith('compact') && event.message.content.some(block => block.text === '/compact')) {
    send({ type: 'system', subtype: 'compact_boundary', uuid: '65cbad40-773f-44fe-8cb9-71df91616d05',
      compact_metadata: { trigger:'auto', pre_tokens:100 } });
    if (mode === 'compact') send({ type: 'system', subtype: 'compact_boundary',
      uuid: '6fceb857-3fe9-4887-9b95-208027127e81', compact_metadata: { trigger:'manual', pre_tokens:100 } });
  }
  if (!plan) {
    send({ type: 'assistant', message: { id: 'm1', role: 'assistant', content: [
      { type: 'tool_use', id: 'tool-1', name: 'mcp__cat-cafe__read_fixture', input: { fixturePrivate: true } },
    ] } });
    send({ type: 'user', message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'tool-1', content: 'fixture private tool result' },
    ] } });
  }
  send({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm2', model: 'fixture' } } });
  send({ type: 'assistant', message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: 'native-persona-honored' }] } });
  send({ type: 'stream_event', event: { type: 'message_stop' } });
  send({ type: 'stream_event', event: { type: 'message_stop' } });
  send({ type: 'result', subtype: 'success', result: 'native-persona-honored', is_error: false, duration_ms: 1,
    duration_api_ms: 0, num_turns: 1, total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 3 } },
    user_message_uuids: [event.uuid], queued_turn_count: 0 });
  send({ type: 'system', subtype: 'session_state_changed', state: 'idle' });
});
