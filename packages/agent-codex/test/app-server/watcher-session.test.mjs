import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import adapter from '../../src/app-server/index.mjs';
import { prepareWatcherPlan, watcherToolHandler } from '../../src/app-server/watcher-session.mjs';
import { readonlyFeatures } from '../../src/readonly-features.mjs';

const threadId = 'e91ef225-2806-4243-a769-000000000001';
const turnId = 'turn-watcher-1';
const cwd = 'G:\\watcher-fixture';
const plan = {
  instructions: 'Original bounded watcher instructions', tools: [{ name: 'watcher_read', inputSchema: { type: 'object' } }],
  outputSchema: { type: 'object', properties: { notes: { type: 'string' } } },
  config: { model_provider: 'openai', mcp_servers: { ambient: { enabled: false } },
    features: { shell_tool: true, hooks: true, enable_request_compression: true },
    model_providers: { openai: { base_url: 'http://127.0.0.1:41624/fixture', supports_websockets: false } } },
};

async function fixture(t, options = {}) {
  const calls = [], order = [];
  const out = new PassThrough(), err = new PassThrough(), exited = new PassThrough({ objectMode: true });
  const send = (data) => out.write(JSON.stringify(data) + '\n');
  const end = async () => { if (out.writableEnded) return; order.push('closed'); out.end(); err.end(); exited.end({ code: 0, signal: null }); };
  const complete = (status = 'completed') => send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status } } });
  let toolResult;
  const proc = { stdout: out, stderr: err, exit: exited, endInput: end, terminate: end,
    async write(buffer) {
      const line = JSON.parse(new TextDecoder().decode(buffer)); calls.push(line);
      const reply = (result) => send({ id: line.id, result });
      if (line.method === 'initialize') reply({ userAgent: 'clowder-ai/0.173.0 (Windows)' });
      if (line.method === 'account/read') reply({ userId: 'test', account: { type: 'chatgpt' }, workspaceRouting: { chatgptAccountId: 'test-workspace' } });
      if (line.method === 'thread/read') reply({ thread: { id: threadId, cwd, modelProvider: 'openai', turns: [{ id: turnId, status: 'completed' }] } });
      if (line.method === 'thread/revert') reply({ thread: { id: threadId, turns: [] } });
      if (['thread/start', 'thread/resume'].includes(line.method)) reply({ thread: { id: threadId, cwd, modelProvider: 'openai' }, model: 'test-model' });
      if (line.method === 'mcpServerStatus/list') reply({ data: options.inventory ?? [], nextCursor: null });
      if (line.method === 'turn/start') {
        order.push('turn/start');
        if (options.toolCall) send({ id: 701, method: 'item/tool/call', params: { threadId, turnId, callId: 'call-1', tool: options.toolCall, arguments: {}, ...options.toolScope } });
        reply({ turn: { id: turnId, status: 'inProgress' } });
        send({ method: 'thread/tokenUsage/updated', params: { threadId, turnId, tokenUsage: {
          last: { inputTokens: 15 }, total: { inputTokens: 1015 }, modelContextWindow: 30000,
        } } });
        if (!options.toolCall && !options.hold) complete();
      }
      if (line.id === 701 && !line.method) { toolResult = line.result ?? line.error; complete(); }
      if (line.method === 'turn/interrupt') { reply({}); complete('interrupted'); }
    },
  };
  const worker = adapter.create().start(); t.after(() => worker.stop());
  const signal = new AbortController().signal;
  const open = await worker.actions.openSession({
    sessionId: 'host-1', cwd, mcpPolicy: [], nativePolicy: { sandbox: 'read-only', approvalPolicy: 'never' },
    ...(options.resume ? { resume: { nativeSessionId: threadId } } : {}),
  }, { signal, nativeRuntime: {
    openProcess: async () => proc,
    authorizeAccount: async () => { order.push('account'); return options.owner !== false; },
    watcher: {
      async prepare(nativeAccount) {
        order.push('prepare');
        assert.equal(nativeAccount.account.type, 'chatgpt');
        assert.equal(nativeAccount.config.model_provider, 'openai_https');
        assert.equal(nativeAccount.config.model_providers.openai_https.base_url, 'https://chatgpt.com/backend-api/codex');
        return options.plan ?? plan;
      },
    },
  } });
  const accepted = Promise.withResolvers();
  const port = {
    async beforeTurn({ threadId: seen, history }) {
      assert.equal(seen, threadId); order.push('before');
      return options.before ? options.before(history) : true;
    },
    async accepted(ids) { assert.deepEqual(ids, { threadId, turnId }); order.push('accepted'); if (options.acceptFails) throw new Error('binding not durable'); accepted.resolve(); },
    async callTool(params) { order.push('tool'); assert.equal(params.threadId, threadId); return { success: true, contentItems: [] }; },
    async completed({ threadId: seen, turnId: turn, usage, history }) {
      assert.equal(seen, threadId); assert.equal(turn, turnId); order.push('completed');
      if (options.plan?.mode === 'panel') {
        assert.equal(usage, undefined);
        return;
      }
      assert.deepEqual(usage, { input_tokens: 15 });
      assert.equal((await history.read()).thread.id, threadId);
      await assert.rejects(history.revert('other-turn'));
      await history.revert(turnId);
      if (options.checkpointFails) throw new Error('checkpoint failed');
    },
  };
  const start = (hasPort = true) => worker.actions.startTurn({ sessionId: 'host-1', invocationId: 'host-1', prompt: 'observe' },
    { signal, nativeRuntime: hasPort ? { watcher: port } : {} });
  return { worker, calls, order, open, start, accepted, toolResult: () => toolResult };
}

test('bounded watcher binds before a new turn and durably completes after a scoped dynamic tool', async t => {
  const f = await fixture(t, { toolCall: 'watcher_read' });
  assert.deepEqual(f.open, { ok: true, binding: { state: 'bound', nativeSessionId: threadId } });
  const it = f.start();
  assert.deepEqual((await it.next()).value, { type: 'native_bound', nativeSessionId: threadId });
  assert.deepEqual(f.order, ['account', 'prepare']);
  assert.deepEqual(await Array.fromAsync(it), [{
    type: 'done', outcome: 'completed',
    messageUsage: { inputTokens: 15, lastTurnInputTokens: 15, contextUsedTokens: 15, contextWindowSize: 30000 },
  }]);
  assert.deepEqual(f.order, ['account', 'prepare', 'before', 'turn/start', 'accepted', 'tool', 'completed']);
  const thread = f.calls.find(c => c.method === 'thread/start').params;
  assert.deepEqual([thread.baseInstructions, thread.developerInstructions, thread.sandbox, thread.approvalPolicy],
    [plan.instructions, '', 'read-only', 'never']);
  assert.deepEqual(thread.dynamicTools.map(t => t.name), ['watcher_read']);
  assert.equal(thread.config.model_context_window, 30000);
  assert.deepEqual(thread.config.mcp_servers, plan.config.mcp_servers);
  assert.ok([...readonlyFeatures, 'hooks', 'multi_agent', 'default_mode_request_user_input',
    'enable_request_compression'].every(feature => thread.config.features[feature] === false));
  assert.equal(thread.config.features.code_mode_host, true);
  assert.equal(thread.config.tools.experimental_request_user_input.enabled, false);
  assert.equal(thread.config['apps._default.enabled'], false);
  assert.equal(thread.config.model_providers.openai.base_url, plan.config.model_providers.openai.base_url);
  assert.deepEqual(f.calls.find(c => c.method === 'turn/start').params.outputSchema, plan.outputSchema);
  assert.equal(f.calls.filter(c => c.method === 'thread/revert').length, 1);
  assert.deepEqual(f.toolResult(), { success: true, contentItems: [] });
  assert.ok(!f.calls.some(c => c.method === 'config/read'));
});

test('cold recovery confirms the original thread and takes its no-model completion', async t => {
  const f = await fixture(t, { resume: true, before: async history => {
    assert.equal((await history.read()).thread.id, threadId); return false;
  } });
  assert.equal(f.open.binding.nativeSessionId, threadId);
  assert.deepEqual(await Array.fromAsync(f.start()), [{ type: 'native_bound', nativeSessionId: threadId }, { type: 'done', outcome: 'completed' }]);
  assert.equal(f.calls.filter(c => c.method === 'turn/start').length, 0);
  assert.equal(f.calls.find(c => c.method === 'thread/resume').params.dynamicTools, undefined);
});

test('a revoked watcher port and a rejected checkpoint cannot yield success', async t => {
  const f = await fixture(t, { checkpointFails: true });
  assert.equal((await Array.fromAsync(f.start(false))).at(-1).outcome, 'failed');
  assert.ok(!f.calls.some(c => c.method === 'turn/start'));
  assert.equal((await Array.fromAsync(f.start())).at(-1).outcome, 'failed');
});

test('Stop targets the accepted watcher turn and does not commit its checkpoint', async t => {
  const f = await fixture(t, { hold: true });
  const draining = Array.fromAsync(f.start());
  await f.accepted.promise;
  assert.deepEqual(await f.worker.actions.cancel({ sessionId: 'host-1', invocationId: 'host-1' }), { ok: true });
  assert.equal((await draining).at(-1).outcome, 'cancelled');
  assert.ok(!f.order.includes('completed'));
  assert.deepEqual(f.calls.find(c => c.method === 'turn/interrupt').params, { threadId, turnId });
});

test('owner rejection prevents watcher preparation and native history reads', async t => {
  const f = await fixture(t, { owner: false, resume: true });
  assert.equal(f.open.ok, false); assert.deepEqual(f.order, ['account', 'closed']);
  assert.ok(!f.calls.some(c => c.method.startsWith('thread/')));
});

test('failure to persist the accepted native ID stops the running watcher', async t => {
  const f = await fixture(t, { hold: true, acceptFails: true });
  assert.equal((await Array.fromAsync(f.start())).at(-1).outcome, 'failed');
  assert.deepEqual(f.calls.filter(c => c.method === 'turn/interrupt').map(c => c.params), [{ threadId, turnId }]);
  assert.ok(f.order.includes('closed')); assert.ok(!f.order.includes('completed'));
});

test('dynamic tool names and native ownership are checked before the Host callback', async t => {
  for (const options of [{ toolCall: 'other_tool' }, { toolCall: 'watcher_read', toolScope: { threadId: 'wrong-thread' } },
    { toolCall: 'watcher_read', toolScope: { turnId: 'wrong-turn' } }]) {
    const f = await fixture(t, options);
    assert.equal((await Array.fromAsync(f.start())).at(-1).outcome, 'completed');
    assert.equal(f.toolResult().success, false); assert.ok(!f.order.includes('tool'));
  }
});

test('only the loopback budget and an empty native MCP inventory admit a watcher turn', async t => {
  const unbounded = { ...plan, config: { ...plan.config, model_context_window: 120000 } };
  const f = await fixture(t, { plan: unbounded });
  assert.equal(f.open.ok, false); assert.ok(!f.calls.some(c => c.method === 'thread/start'));
  const g = await fixture(t, { inventory: [{ name: 'extra', tools: { unrelated: { name: 'unrelated' } } }] });
  assert.equal((await Array.fromAsync(g.start())).at(-1).errorCode, 'codex_mcp_inventory_mismatch');
  assert.ok(!g.calls.some(c => c.method === 'turn/start'));
});

test('history port expires when the checkpoint callback returns', async t => {
  let expired;
  const f = await fixture(t, { before: history => { expired = history; return false; } });
  assert.equal((await Array.fromAsync(f.start())).at(-1).outcome, 'completed');
  assert.deepEqual(Object.keys(expired).sort(), ['read', 'revert']);
  await assert.rejects(expired.read()); await assert.rejects(expired.revert(turnId));
  assert.ok(!f.calls.some(c => c.method === 'thread/read' || c.method === 'thread/revert'));
});

test('the Panel plan keeps all ambient MCP disabled without a bounded model endpoint', async () => {
  const plan = {
    mode: 'panel',
    instructions: 'Watch the admitted thread',
    tools: [{ name: 'cat_cafe_offer_suggestion', inputSchema: { type: 'object' } }],
    outputSchema: {},
    config: { mcp_servers: { ambient: { enabled: false } } },
  };
  const port = { prepare: async () => plan };
  assert.deepEqual(await prepareWatcherPlan(port), {
    ...plan, config: { ...plan.config, model_provider: 'openai' },
  });
  plan.config.mcp_servers.ambient.enabled = true;
  await assert.rejects(prepareWatcherPlan(port), /Invalid .*watcher plan/);
});

test('a panel tool receipt only follows the scoped Host result', async () => {
  const item = { threadId: 'native-1', turnId: 'turn-1', tool: 'cat_cafe_offer_suggestion', callId: 'call-1', arguments: {} };
  const plan = { nativeId: item.threadId, watcher: { tools: [{ name: item.tool }] } };
  const received = [];
  const result = { success: true, contentItems: [] };
  const handler = watcherToolHandler(
    plan, { id: item.turnId }, { callTool: async (input) => { assert.deepEqual(input, item); return result; } },
    Promise.resolve(), new AbortController().signal,
    (...values) => received.push(values),
  );
  assert.equal(await handler(item), result);
  assert.deepEqual(received, [[item, result]]);
  await handler({ ...item, threadId: 'other' });
  assert.equal(received.length, 1);
});



test('a panel round runs dynamic tools and emits only its admitted tool receipt without checkpoint RPC', async (t) => {
  const f = await fixture(t, {
    toolCall: 'watcher_read',
    plan: { ...plan, mode: 'panel', config: { model_provider: 'openai', mcp_servers: {} } },
  });
  assert.equal(f.open.ok, true);
  assert.deepEqual(await Array.fromAsync(f.start()), [
    { type: 'native_bound', nativeSessionId: threadId },
    { type: 'tool_call', name: 'watcher_read', callId: 'call-1' },
    { type: 'tool_result', callId: 'call-1', status: 'ok' },
    { type: 'done', outcome: 'completed' },
  ]);
  assert.equal(f.calls.find(({ method }) => method === 'turn/start').params.outputSchema, undefined);
  assert.ok(!f.calls.some(({ method }) => method === 'thread/read' || method === 'thread/revert'));
});
