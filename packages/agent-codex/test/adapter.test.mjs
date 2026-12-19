import assert from 'node:assert/strict';
import { mkdtempDisposable, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import declaration from '../agent-adapter-v2.json' with { type: 'json' };
import plugin from '../src/adapter.mjs';
import packaged from '../src/index.mjs';
import { fixture, member, nativeThread, nativeTurn, turn } from './app-server/fixture.mjs';

test('every Codex carrier explicitly declares a scoped process for listing and inspecting local history', () => {
  const [client] = declaration.adapters;
  for (const carrier of client.carriers) {
    for (const action of ['listLocalSessions', 'inspectLocalSession']) {
      const plans = client.launchPlan.filter((plan) => plan.action === action && plan.carrier === carrier);
      assert.equal(plans.length, 1, `${carrier}.${action}`);
      const [plan] = plans;
      assert.deepEqual(plan.executable, {
        source: 'packageNode',
        command: 'src/app-server/launch-helper.mjs',
        nativeInput: { command: 'codex', accountHistoryControl: true },
      });
      assert.equal(plan.cwd, 'workspace');
      assert.equal(plan.transport, 'stdio');
    }
  }
});

test('the single Codex declaration keeps local and old official App Server aliases aligned', async () => {
  const [adapter] = declaration.adapters;
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const manifest = await readFile(new URL('../plugin.yaml', import.meta.url), 'utf8');
  const pluginId = /^pluginId:\s*(\S+)$/m.exec(manifest)?.[1];
  const local = 'plugin:local.agent-codex-app-server-candidate/codex-app-server';
  const official = 'plugin:official.agent-codex/codex-app-server';
  assert.equal(pluginId, 'official.agent-codex');
  assert.equal(adapter.id, 'codex');
  assert.deepEqual(adapter.carriers, ['app_server', 'cli']);
  assert.deepEqual(adapter.legacyRefs, [local, official]);
  assert.equal(new Set(adapter.legacyRefs).size, 2);
  assert.equal(adapter.legacyRefs[0], local, 'the local candidate alias stays first');
  assert.ok(!adapter.legacyRefs.includes(`plugin:${pluginId}/${adapter.id}`), 'the canonical contribution ref is not an alias');
  assert.ok(official.startsWith(`plugin:${pluginId}/`), 'the old official alias resolves within the same plugin');
  assert.ok(pkg.files.includes('agent-adapter-v2.json'), 'the production declaration is included in the package');
});

test('the single Codex client keeps app-server controls inside the same client', () => {
  const { actions } = packaged.create().start();
  assert.equal(actions['codex.describe']().title, 'Codex');
  assert.deepEqual(
    actions['codex.inspectSessionContinuity']({ sessionId: 'native-thread', carrier: 'app_server' }, {}),
    { evidence: { kind: 'unavailable', reason: 'binding_mismatch' } },
  );
  assert.deepEqual(
    actions['codex.inspectSessionContinuity']({ sessionId: 'native-thread' }, {}),
    { evidence: { kind: 'unavailable', reason: 'carrier_unsupported' } },
  );
});

test('the packaged Codex adapter advertises read receipts only for the App Server that emits them', async (t) => {
  const running = packaged.create().start();
  const f = fixture({ holdTurn: true });
  t.after(() => f.stop());
  t.after(() => running.stop());
  const { actions } = running;
  assert.equal(actions['codex.describe']().input, undefined);
  assert.equal(actions['codex.describe']({ carrier: 'cli' }).input, undefined);
  assert.deepEqual(actions['codex.input']({ carrier: 'cli' }), { status: 'turn_ended' });

  const carrier = 'app_server';
  const description = actions['codex.describe']({ carrier });
  assert.deepEqual(description.input, { steer: true, readReceipt: true, inspect: true });
  assert.equal((await actions['codex.openSession']({ ...member, carrier }, f.context)).ok, true);
  const stream = actions['codex.startTurn']({ ...turn, carrier }, f.context);
  assert.equal((await stream.next()).value.type, 'native_bound');
  const input = { ...turn, carrier, deliveryId: 'append-one', text: 'One addition', messageIds: ['one'] };
  assert.deepEqual(await actions['codex.input'](input), { status: 'accepted' });
  f.processes[0].send({ method: 'item/completed', params: {
    threadId: nativeThread, turnId: nativeTurn, item: { type: 'userMessage', clientId: input.deliveryId },
  } });
  f.processes[0].terminal(nativeThread, nativeTurn, 'completed');
  assert.deepEqual((await stream.next()).value, { type: 'input_read', deliveryId: input.deliveryId });
  assert.deepEqual((await stream.next()).value, { type: 'done', outcome: 'completed' });
  assert.equal(actions['codex.describe']({ carrier: 'cli' }).input, undefined);
  await stream.return();
});

test('the Codex client plans managed login without an execution port', () => {
  const { actions } = packaged.create().start();
  const inaccessibleNativeRuntime = new Proxy({}, {
    get() {
      assert.fail('a credential-free login plan must not access a native port');
    },
  });
  assert.deepEqual(
    actions['codex.login']({ args: ['untrusted'] }, { nativeRuntime: inaccessibleNativeRuntime }),
    ['-c', 'cli_auth_credentials_store="file"', 'login'],
  );
});

test('the Codex client consumes one pre-authorized catalog read', async () => {
  const { actions } = packaged.create().start();
  const signal = new AbortController().signal;
  let calls = 0;
  const context = {
      signal,
      nativeRuntime: {
        async readCatalog(...input) {
          assert.deepEqual(input, [signal]);
          calls++;
          return { models: [{ visibility: 'list', slug: 'shown' }] };
        },
      },
  };
  const catalog = await actions['codex.catalog']({ args: ['do-not-run'] }, context);
  assert.deepEqual(catalog.models, [{ value: 'shown', label: 'shown' }]);
  assert.equal(catalog.status, 'live');
  assert.equal(calls, 1);
  await assert.rejects(actions['codex.catalog']({}, { signal }), /catalog_unavailable/);
});


test('Codex exec binds its native identifier, streams once, forwards usage, and resumes over stdin', async (t) => {
  await using home = await mkdtempDisposable(join(tmpdir(), 'codex-opts-'));
  const previous = process.env;
  process.env = { ...previous, CODEX_HOME: home.path, ProgramData: home.path, CODEX_API_KEY: '',
    OPENAI_API_KEY: '', OPENAI_BASE_URL: '', OPENAI_API_BASE: '' };
  t.after(() => { process.env = previous; });
  const { actions } = plugin.create().start();
  const records = [];
  const context = {
    signal: new AbortController().signal,
    nativeRuntime: {
      prepare: async () => ({}),
      async *run(plan) {
        records.push(plan);
        for (const value of [
          { type: 'thread.started', thread_id: 'native-thread' },
          { type: 'item.agent_message.delta', item_id: 'item-1', delta: 'hello' },
          { type: 'item.completed', item: { id: 'item-1', type: 'agent_message', text: 'hello' } },
          { type: 'turn.completed', usage: { input_tokens: 11, output_tokens: 4, cached_input_tokens: 2 } },
        ]) yield { kind: 'record', value };
        yield { kind: 'exit', code: 0 };
      },
    },
  };
  const probe = await actions.detect({ requestId: 'detect', planId: 'codex-exec-detect' }, {
    signal: context.signal,
    nativeRuntime: {
      async openProcess(input) {
        assert.deepEqual(input, { hostSessionId: 'detect', planId: 'codex-exec-detect' });
        return {
          async endInput() {},
          async terminate() {},
          stdout: [Buffer.from('codex-cli 0.169.1')],
          stderr: [],
          exit: [{ code: 0 }],
        };
      },
    },
  });
  assert.equal(probe.status, 'login-required');
  assert.equal(probe.version, '0.169.1');
  assert.equal(probe.configurationMode, 'native');
  assert.equal(probe.requiresSetup, true);
  assert.equal(probe.setupTarget, 'inline');
  const sessionId = 'host-session';
  const open = await actions.openSession({ sessionId, instructions: 'identity' }, context);
  assert.deepEqual(open, { ok: true, binding: { state: 'pending_first_input' } });
  const first = await Array.fromAsync(actions.startTurn({ sessionId, invocationId: 'first', prompt: 'stdin secret' }, context));
  assert.deepEqual(first, [
    { type: 'native_bound', nativeSessionId: 'native-thread' },
    { type: 'output', text: 'hello' },
    { type: 'done', outcome: 'completed', messageUsage: { inputTokens: 11, outputTokens: 4, cacheReadTokens: 2 } },
  ]);
  assert.equal(records[0].stdin, 'stdin secret');
  assert.deepEqual(records[0].args, ['exec', '--json', '-c', 'developer_instructions="identity"', '--', '-']);
  await Array.fromAsync(actions.startTurn({ sessionId, invocationId: 'second', prompt: 'continue' }, context));
  assert.deepEqual(records[1].args.slice(0, 3), ['exec', 'resume', 'native-thread']);
  assert.deepEqual(actions.release({ sessionId }), { ok: true });
  await assert.rejects(Array.fromAsync(actions.startTurn({ sessionId, invocationId: 'released', prompt: '' }, context)), /unavailable/i);
});

test('Codex exec rejects an unapproved resume and requires a native terminal even on successful exit', async () => {
  const { actions } = plugin.create().start();
  const context = {
    signal: new AbortController().signal,
    nativeRuntime: {
      prepare: async () => ({ nativeSessionId: 'other-session' }),
      async *run() {
        yield { kind: 'exit', code: 0 };
      },
    },
  };
  const session = { sessionId: 'host-session', instructions: 'identity' };
  assert.equal((await actions.openSession({ ...session, resume: { nativeSessionId: 'expected' } }, context)).code, 'resume_unavailable');
  assert.equal((await actions.openSession(session, context)).ok, true);
  assert.deepEqual(await Array.fromAsync(actions.startTurn({ ...session, invocationId: 'empty', prompt: 'hello' }, context)), [
    { type: 'done', outcome: 'failed' },
  ]);
});

test('Codex CLI reads current context only from the exact captured turn append', async (t) => {
  const prompt = 'Use the accepted input';
  const thread = 'native-session';
  const time = 10_000;
  const record = (payload, timestamp = time) => JSON.stringify({
    type: 'event_msg', payload, timestamp: new Date(timestamp).toISOString(),
  });
  const started = record({ type: 'task_started', turn_id: 'native-turn' });
  const user = record({ type: 'user_message', message: prompt });
  const tokens = (window, timestamp) => record({
    type: 'token_count', info: { model_context_window: window, last_token_usage: { input_tokens: 32 } },
  }, timestamp);
  const complete = record({ type: 'task_complete', turn_id: 'native-turn' });
  for (const { name, accepted, lines = [started, user, tokens(2000), complete], id = thread, headerId = thread, repeat = false } of [
    { name: 'latest exact usage beats old rate-limit row', accepted: true, lines: [tokens(1000, 2_000), started, user, tokens(2000), complete] },
    { name: 'different file binding', id: 'other' },
    { name: 'foreign file header', headerId: 'other' },
    { name: 'unclosed turn', lines: [started, user, tokens(2000)] },
    { name: 'captured range missing start', lines: [tokens(2000), complete] },
    { name: 'foreign input', lines: [started, record({ type: 'user_message', message: 'different' }), tokens(2000), complete] },
    { name: 'crossed native turn', lines: [record({ type: 'task_started', turn_id: 'other' }), user, tokens(2000), complete] },
    { name: 'second span', lines: [started, user, tokens(2000), complete, started] },
    { name: 'repeated file capture', repeat: true },
  ]) await t.test(name, async () => {
    const { actions } = plugin.create().start();
    const append = {
      kind: 'session_file_append', nativeSessionId: id, startedAt: 9_000, completedAt: 11_000,
      header: JSON.stringify({ type: 'session_meta', payload: { id: headerId } }),
      appended: lines.join('\n') + '\n',
    };
    const context = {
      signal: new AbortController().signal,
      nativeRuntime: {
        prepare: async () => ({}),
        async *run() {
          yield { kind: 'record', value: { type: 'thread.started', thread_id: thread } };
          yield { kind: 'record', value: { type: 'turn.started', turn_id: 'native-turn' } };
          yield { kind: 'record', value: { type: 'turn.completed', usage: { input_tokens: 11 } } };
          yield append;
          if (repeat) yield append;
          yield { kind: 'exit', code: 0 };
        },
      },
    };
    const sessionId = 'host-session';
    assert.equal((await actions.openSession({ sessionId, instructions: 'identity' }, context)).ok, true);
    const events = await Array.fromAsync(actions.startTurn({ sessionId, invocationId: 'one', prompt }, context));
    assert.deepEqual(events.at(-1), {
      type: 'done', outcome: 'completed', messageUsage: { inputTokens: 11,
        ...(accepted ? { contextWindowSize: 2000, contextUsedTokens: 32 } : {}) },
    });
  });
});

test('uncoordinated CLI completion preserves interleaved tool chronology when text is unchanged', async () => {
  const { actions } = plugin.create().start();
  const command = { id: 'tool', type: 'command_execution', command: 'fixture', status: 'in_progress' };
  const context = {
    signal: new AbortController().signal,
    nativeRuntime: {
      prepare: async () => ({ allowTools: true }),
      async *run() {
        for (const value of [
          { type: 'thread.started', thread_id: 'native-thread' },
          { type: 'item.agent_message.delta', item_id: 'answer', delta: 'Result.' },
          { type: 'item.started', item: command },
          { type: 'item.completed', item: { ...command, status: 'completed' } },
          { type: 'item.completed', item: { id: 'answer', type: 'agent_message', text: 'Result.' } },
          { type: 'turn.completed' },
        ]) yield { kind: 'record', value };
        yield { kind: 'exit', code: 0 };
      },
    },
  };
  const sessionId = 'host-session';
  assert.equal((await actions.openSession({ sessionId, instructions: 'identity' }, context)).ok, true);
  const events = await Array.fromAsync(actions.startTurn({
    sessionId, invocationId: 'one', prompt: 'Work.',
    nativeSignatureProfile: { roleId: 'member', name: 'Fixture', model: 'GPT-X' },
  }, context));
  assert.deepEqual(events.map(({ type }) => type), ['native_bound', 'output', 'tool_call', 'tool_result', 'done']);
  assert.deepEqual(events[1], { type: 'output', text: 'Result.' });
  assert.equal(events.at(-1).signature.text, '\n\n[Fixture/GPT-X🐾]');
});

test('Codex projects only the admitted scoped MCP server and never publishes its ephemeral thread ID', async () => {
  const { actions } = plugin.create().start();
  const admitted = { id: 'call-1', type: 'mcp_tool_call', server: 'member_tools', tool: 'probe', arguments: { marker: true } };
  const failed = { ...admitted, id: 'call-2' };
  const foreign = { ...admitted, id: 'foreign-id', server: 'ambient_tools' };
  const nativeOutcome = {
    ...admitted,
    status: 'completed',
    result: { content: [{ type: 'text', text: 'admitted-output' }, { type: 'image', data: 'omitted-image' }] },
  };
  const context = {
    signal: new AbortController().signal,
    nativeRuntime: {
      prepare: async () => ({ scopedMcpServer: 'member_tools', allowTools: true }),
      async *run(plan) {
        assert.equal(plan.args[0], 'exec');
        assert.ok(!plan.args.includes('resume'));
        for (const value of [
          { type: 'thread.started', thread_id: 'ephemeral-thread' },
          { type: 'item.started', item: foreign },
          { type: 'item.completed', item: { ...foreign, status: 'completed' } },
          { type: 'item.started', item: { id: 'cmd', type: 'command_execution', command: 'not an MCP tool' } },
          { type: 'item.completed', item: { id: 'foreign-edit', type: 'file_change', status: 'completed' } },
          { type: 'item.completed', item: { ...nativeOutcome, id: 'orphan' } },
          { type: 'item.started', item: admitted },
          { type: 'item.started', item: admitted },
          { type: 'item.completed', item: { ...nativeOutcome, tool: 'different_tool' } },
          { type: 'item.completed', item: nativeOutcome },
          { type: 'item.completed', item: nativeOutcome },
          { type: 'item.started', item: failed },
          { type: 'item.completed', item: { ...failed, status: 'failed', error: { message: 'tool-error' } } },
          { type: 'item.completed', item: { id: 'answer', type: 'agent_message', text: 'hello' } },
          { type: 'turn.completed', usage: { input_tokens: 4 } },
        ]) yield { kind: 'record', value };
        yield { kind: 'exit', code: 0 };
      },
    },
  };
  const session = { sessionId: 'scoped', instructions: 'approved role' };
  assert.deepEqual(await actions.openSession(session, context), { ok: true, binding: { state: 'pending_first_input' } });
  assert.deepEqual(await Array.fromAsync(actions.startTurn({ ...session, invocationId: 'scope-invocation', prompt: 'hello' }, context)), [
    { type: 'tool_call', callId: 'call-1', name: 'mcp:member_tools/probe', input: { marker: true } },
    { type: 'tool_result', callId: 'call-1', status: 'ok', output: 'admitted-output' },
    { type: 'tool_call', callId: 'call-2', name: 'mcp:member_tools/probe', input: { marker: true } },
    { type: 'tool_result', callId: 'call-2', status: 'error', output: 'tool-error' },
    { type: 'output', text: 'hello' },
    { type: 'done', outcome: 'completed', messageUsage: { inputTokens: 4 } },
  ]);
});

test('Codex accepts MCP scope only from the native grant and a scoped lease cannot resume ordinary history', async () => {
  const { actions } = plugin.create().start();
  const item = { id: 'call-1', type: 'mcp_tool_call', server: 'member_tools', tool: 'probe' };
  const context = {
    signal: new AbortController().signal,
    nativeRuntime: {
      prepare: async () => ({ nativeSessionId: 'ordinary-native-id' }),
      async *run() {
        yield { kind: 'record', value: { type: 'item.started', item } };
        yield { kind: 'record', value: { type: 'item.completed', item: { ...item, status: 'completed' } } };
        yield { kind: 'record', value: { type: 'turn.completed' } };
        yield { kind: 'exit', code: 0 };
      },
    },
  };
  const session = { sessionId: 'ordinary', instructions: 'identity', scopedMcpServer: 'member_tools' };
  assert.equal((await actions.openSession(session, context)).ok, true);
  const events = await Array.fromAsync(actions.startTurn({ ...session, invocationId: 'ordinary-invocation', prompt: 'hello' }, context));
  assert.deepEqual(events.map(({ type }) => type), ['done']);
  const corruptedGrant = {
    ...context,
    nativeRuntime: {
      ...context.nativeRuntime,
      prepare: async () => ({ nativeSessionId: 'ordinary-native-id', scopedMcpServer: 'member_tools' }),
    },
  };
  const reply = await actions.openSession({
    ...session, resume: { nativeSessionId: 'ordinary-native-id' },
  }, corruptedGrant);
  assert.equal(reply.code, 'resume_unavailable');
});

test('Codex scoped cancellation reaches the native run and suppresses late tool output', async () => {
  const { actions } = plugin.create().start();
  let runSignal;
  const tool = { id: 'call-1', type: 'mcp_tool_call', server: 'member_tools', tool: 'probe' };
  const context = {
    signal: new AbortController().signal,
    nativeRuntime: {
      prepare: async () => ({ scopedMcpServer: 'member_tools' }),
      async *run(_plan, signal) {
        runSignal = signal;
        yield { kind: 'record', value: { type: 'thread.started', thread_id: 'ephemeral' } };
        yield { kind: 'record', value: { type: 'item.started', item: tool } };
        assert.equal(signal.aborted, true);
        yield { kind: 'record', value: { type: 'item.completed', item: { ...tool, status: 'completed' } } };
        yield { kind: 'exit', code: null };
      },
    },
  };
  const session = { sessionId: 'scoped-cancel', instructions: 'identity' };
  assert.equal((await actions.openSession(session, context)).ok, true);
  const input = { ...session, invocationId: 'owned-invocation', prompt: 'hello' };
  const stream = actions.startTurn(input, context);
  assert.equal((await stream.next()).value.type, 'tool_call');
  assert.deepEqual(actions.cancel({ ...input, invocationId: 'foreign' }), { ok: false, code: 'turn_ended' });
  assert.equal(runSignal.aborted, false);
  assert.deepEqual(actions.cancel(input), { ok: true });
  assert.deepEqual((await stream.next()).value, { type: 'done', outcome: 'cancelled' });
  assert.equal((await stream.next()).done, true);
  assert.deepEqual(actions.release(session), { ok: true });
  await assert.rejects(Array.fromAsync(actions.startTurn(input, context)), /unavailable/i);
});

test('Codex streams command, MCP and file changes only when Host grants allowTools', async () => {
  const { actions } = plugin.create().start();
  const cmd = { id: 'cmd-1', type: 'command_execution', command: 'echo hi', aggregated_output: 'hi', exit_code: 0, status: 'completed' };
  const mcp = { id: 'mcp-1', type: 'mcp_tool_call', server: 'cat-cafe', tool: 'search', status: 'completed', result: { content: [{ type: 'text', text: 'found' }] } };
  const edit = {
    id: 'edit-1', type: 'file_change', status: 'completed',
    changes: [{ path: 'private-file-canary', diff: 'private-diff-canary' }],
  };
  const failedEdit = { ...edit, id: 'edit-2', status: 'failed', error: { message: 'private-error-canary' } };
  const context = {
    signal: new AbortController().signal,
    nativeRuntime: {
      prepare: async () => ({ allowTools: true }),
      async *run() {
        for (const value of [
          { type: 'thread.started', thread_id: 'native-cli-1' },
          { type: 'item.started', item: cmd },
          { type: 'item.completed', item: { ...edit, id: cmd.id } },
          { type: 'item.completed', item: cmd },
          { type: 'item.started', item: mcp },
          { type: 'item.completed', item: mcp },
          { type: 'item.completed', item: edit },
          { type: 'item.completed', item: edit },
          { type: 'item.started', item: failedEdit },
          { type: 'item.started', item: failedEdit },
          { type: 'item.completed', item: failedEdit },
          { type: 'item.completed', item: { id: 'ans', type: 'agent_message', text: 'ok' } },
          { type: 'turn.completed', usage: { input_tokens: 5, output_tokens: 2 } },
        ]) yield { kind: 'record', value };
        yield { kind: 'exit', code: 0 };
      },
    },
  };
  const open = await actions.openSession({ sessionId: 'cli-1', instructions: 'sys' }, context);
  assert.equal(open.ok, true);
  const events = await Array.fromAsync(actions.startTurn({ sessionId: 'cli-1', invocationId: 'inv-cli', prompt: 'hi' }, context));
  assert.deepEqual(events.map((e) => e.type), [
    'native_bound',
    'tool_call',
    'tool_result',
    'tool_call',
    'tool_result',
    'tool_call',
    'tool_result',
    'tool_call',
    'tool_result',
    'output',
    'done',
  ]);
  assert.deepEqual(events.filter((event) => event.callId === edit.id || event.callId === failedEdit.id), [
    { type: 'tool_call', callId: edit.id, name: 'file_change' },
    { type: 'tool_result', callId: edit.id, status: 'ok' },
    { type: 'tool_call', callId: failedEdit.id, name: 'file_change' },
    { type: 'tool_result', callId: failedEdit.id, status: 'error' },
  ]);
  assert.deepEqual(events.at(-1), { type: 'done', outcome: 'completed', messageUsage: { inputTokens: 5, outputTokens: 2 } });

  const noTools = { ...context, nativeRuntime: { ...context.nativeRuntime, prepare: async () => ({ allowTools: false }) } };
  assert.equal((await actions.openSession({ sessionId: 'read-only', instructions: 'sys' }, noTools)).ok, true);
  const restricted = await Array.fromAsync(
    actions.startTurn({ sessionId: 'read-only', invocationId: 'inv-read-only', prompt: 'hi' }, noTools),
  );
  assert.deepEqual(restricted.map((event) => event.type), ['native_bound', 'output', 'done']);
});

test('the Codex client uses the same fixed quota GET and preserves body priority and header-only values', async () => {
  const { actions } = packaged.create().start();
  const signal = new AbortController().signal;
  let requests = 0;
  const context = {
    signal,
    nativeRuntime: {
      async requestJson(...args) {
        assert.deepEqual(args, [{ requestId: 'quota', body: {} }, signal]);
        requests++;
        return {
          status: 200,
          statusText: '',
          payload: {
            observedAt: 12345,
            usage: { rate_limit: { primary_window: { used_percent: 14.25, limit_window_seconds: 7200 } } },
            headers: {
              'x-codex-primary-used-percent': '89',
              'x-codex-primary-reset-at': '1893456000',
              'x-codex-secondary-used-percent': '7',
              'x-codex-credits-balance': '12.5',
            },
          },
        };
      },
    },
  };
  const expected = {
    source: 'provider-response',
    observedAt: 12345,
    windows: [
      { id: 'codex-main', label: '2小时使用限额', unit: 'ratio', used: 0.1425, resetsAt: '2030-01-01T00:00:00.000Z' },
      { id: 'codex-main', label: '每周使用限额', unit: 'ratio', used: 0.07 },
      { id: 'codex-overflow', label: '溢出额度', unit: 'ratio', used: 0.875 },
    ],
  };
  assert.deepEqual(await actions['codex.quota']({ url: 'https://irrelevant.example' }, context), expected);
  assert.equal(requests, 1);
  await assert.rejects(actions['codex.quota']({}, { signal }), /quota_unavailable/);
  await assert.rejects(
    actions['codex.quota']({}, { signal, nativeRuntime: { requestJson: async () => ({ status: 429 }) } }),
    /quota_unavailable/,
  );
  await assert.rejects(
    actions['codex.quota']({}, {
      signal,
      nativeRuntime: {
        requestJson: async () => ({ status: 200, payload: { observedAt: 12345, usage: {}, headers: {} } }),
      },
    }),
    /quota_unavailable/,
  );
});

test('the Codex client runs history RPC through the scoped Host connection', async () => {
  const { actions } = packaged.create().start();
  const signal = new AbortController().signal;
  const sessionId = '9605a591-75d1-48e9-b7fa-d861a29f16eb';
  const thread = { id: sessionId, cwd: '/workspace', preview: 'visible first line', updatedAt: 1 };
  const metadata = {
    sessionId, projectPath: thread.cwd, firstPrompt: thread.preview, lastActivityAt: 1000,
    clientId: 'openai', turnCount: null,
  };
  const calls = [];
  const context = {
    signal,
    nativeRuntime: {
      async withControlConnection(scopedSignal, run) {
        assert.equal(scopedSignal, signal);
        return run({
          async request(method, params) {
            calls.push([method, params]);
            if (method === 'thread/list') return { data: params.sourceKinds[0] === 'cli' ? [thread] : [] };
            assert.equal(params.threadId, sessionId);
            return { thread };
          },
        });
      },
    },
  };
  calls.length = 0;
  assert.deepEqual(
    await actions['codex.listLocalSessions']({ limit: 3, cwd: 'ignored', account: 'ignored' }, context),
    { sessions: [metadata], limited: false },
  );
  assert.deepEqual(
    await actions['codex.inspectLocalSession']({ sessionId, cwd: 'ignored', account: 'ignored' }, context),
    metadata,
  );
  assert.deepEqual(calls.map(([method]) => method), ['thread/list', 'thread/list', 'thread/read', 'thread/resume']);
});
