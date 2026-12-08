import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, member, nativeThread, nativeTurn, turn } from './fixture.mjs';

test('F322 imported history can replace a failed pre-turn carrier while still requiring the saved ID', async (t) => {
    const f = fixture({ resumeFrames: [null], onResume() {
      if (f.starts.length === 1) f.processes[0].disconnect();
    } });
    t.after(() => f.stop());
    f.context.nativeRuntime.replaceProcess = async (signal) => {
      assert.equal(f.processes[0].lifecycle.ended, true);
      return f.context.nativeRuntime.openProcess(f.starts[0].plan, signal);
    };
    const result = await f.actions.openSession({ ...member, resume: { nativeSessionId: nativeThread } }, f.context);
    assert.deepEqual(result, { ok: true, binding: { state: 'bound', nativeSessionId: nativeThread } });
    assert.equal(f.starts.length, 2);
    for (const { writes } of f.processes) {
      assert.deepEqual(writes.filter(({ method }) => method === 'thread/resume').map(({ params }) => params.threadId), [nativeThread]);
      assert.ok(!writes.some(({ method }) => method === 'thread/start' || method === 'turn/start'));
    }
  });

test('F322 a second carrier reporting a different or missing saved thread cannot authorize a new thread', async (t) => {
  for (const frame of [
    { result: { thread: { id: 'different' } } },
    { error: { code: -32600, message: 'no rollout found for thread id 87af1625-0b14-4b2e-8a38-02e43ed38635' } },
  ]) {
    const id = '87af1625-0b14-4b2e-8a38-02e43ed38635';
    const f = fixture({ resumeFrames: [null, frame], onResume() {
      if (f.starts.length === 1) f.processes[0].disconnect();
    } });
    t.after(() => f.stop());
    f.context.nativeRuntime.replaceProcess = (signal) => f.context.nativeRuntime.openProcess(f.starts[0].plan, signal);
    const result = await f.actions.openSession({ ...member, resume: { nativeSessionId: id } }, f.context);
    assert.equal(result.code, 'failed');
    assert.equal(f.starts.length, 2);
    assert.ok(f.processes.every(({ writes }) => writes.every(({ method }) => method !== 'thread/start')));
  }
});

test('F296 automatic compaction steers the same accepted turn with the exact recorded source context', async (t) => {
    const f = fixture({ onTurnStart({ reply, send }) {
      reply({ turn: { id: nativeTurn, status: 'inProgress', items: [] } });
      const item = { id: 'compaction', type: 'contextCompaction' };
      send({ method: 'item/completed', params: { threadId: nativeThread, turnId: 'foreign', item } });
      for (let i = 0; i < 2; i++)
        send({ method: 'item/completed', params: { threadId: nativeThread, turnId: nativeTurn, item } });
    }, onSteer({ reply, send }) {
      reply({ turnId: nativeTurn });
      send({ method: 'turn/completed', params: { threadId: nativeThread, turn: { id: nativeTurn, status: 'completed' } } });
    } });
    t.after(() => f.stop());
    const receipts = [];
    const source = { message: 'Same request.', applicationContext: 'Recorded Host source context.' };
    f.context.nativeRuntime.prepareActiveWorkContinuation = async (receipt) => {
      assert.equal(f.processes[0].writes.filter(({ method }) => method === 'turn/steer').length, 0);
      receipts.push(receipt);
      return source;
    };
    assert.equal((await f.actions.openSession(member, f.context)).ok, true);
    const events = await Array.fromAsync(f.actions.startTurn(turn, f.context));
    const observations = events.filter(({ type }) => type === 'compaction_observed');
    assert.equal(observations.length, 1);
    assert.deepEqual(receipts, [{ runtimeSessionId: nativeThread, eventId: observations[0].observation.eventId }]);
    const steers = f.processes[0].writes.filter(({ method }) => method === 'turn/steer');
    assert.equal(steers.length, 1);
    assert.deepEqual(steers[0].params, {
      threadId: nativeThread, expectedTurnId: nativeTurn, input: [{ type: 'text', text: source.message }],
      additionalContext: { 'cat-cafe.active-work': { kind: 'application', value: source.applicationContext } },
    });
    assert.equal(events.at(-1).outcome, 'completed');
  });

test('F296 suppresses the recorded steer when the same turn ends while the ledger is pending', async (t) => {
    const recording = Promise.withResolvers();
    const f = fixture({ onTurnStart({ reply, send }) {
      reply({ turn: { id: nativeTurn, status: 'inProgress', items: [] } });
      send({ method: 'item/completed', params: { threadId: nativeThread, turnId: nativeTurn,
        item: { id: 'compaction', type: 'contextCompaction' } } });
    } });
    t.after(() => f.stop());
    const settled = Promise.withResolvers();
    f.context.nativeRuntime.prepareActiveWorkContinuation = async () => {
      recording.resolve();
      return settled.promise;
    };
    assert.equal((await f.actions.openSession(member, f.context)).ok, true);
    const events = Array.fromAsync(f.actions.startTurn(turn, f.context));
    await recording.promise;
    f.processes[0].terminal(nativeThread, nativeTurn, 'completed');
    await new Promise((resolve) => setImmediate(resolve));
    settled.resolve({ message: 'Same request.', applicationContext: 'Recorded Host source context.' });
    assert.equal((await events).at(-1).outcome, 'completed');
    assert.ok(f.processes[0].writes.every(({ method }) => method !== 'turn/steer'));
  });

test('F306 approved Computer Use consent is handled by the exact active provider item',
  { todo: 'the Worker does not yet project the MCP approval authority' }, async (t) => {
    const f = fixture({ onTurnStart({ reply, send }) {
      reply({ turn: { id: nativeTurn, status: 'inProgress', items: [] } });
      const coordinates = { threadId: nativeThread, turnId: nativeTurn };
      send({ method: 'item/started', params: { ...coordinates, item: {
        id: 'computer-use-item', type: 'mcpToolCall', status: 'inProgress', server: 'cua_repl',
        tool: 'js', pluginId: 'computer-use@openai-bundled',
      } } });
      for (const [event, status] of [['started', 'inProgress'], ['completed', 'approved']]) send({
        method: 'item/autoApprovalReview/' + event,
        params: { ...coordinates, targetItemId: 'computer-use-item', reviewId: 'review-fixture',
          action: { type: 'mcpToolCall', server: 'cua_repl', toolName: 'js' }, review: { status } },
      });
      send({ id: 79, method: 'mcpServer/elicitation/request', params: {
        ...coordinates, serverName: 'cua_repl', mode: 'form', message: 'Fixture consent',
        requestedSchema: { type: 'object', properties: {}, additionalProperties: false },
        _meta: { callId: 'computer-use-item', codex_approval_kind: 'mcp_tool_call',
          connector_id: 'computer-use', tool_name: 'get_app_state', tool_params: { app: 'fixture.app' } },
      } });
      send({ method: 'turn/completed', params: { threadId: nativeThread, turn: { id: nativeTurn, status: 'completed' } } });
    } });
    t.after(() => f.stop());
    const accepted = [];
    const context = { ...f.context, nativeRuntime: { ...f.context.nativeRuntime,
      requestInteraction: async ({ provider }) => { accepted.push(provider); return { kind: 'answers', answers: {} }; },
    } };
    assert.equal((await f.actions.openSession(member, context)).ok, true);
    await Array.fromAsync(f.actions.startTurn(turn, context));
    assert.equal(accepted.length, 1);
    assert.equal(accepted[0].itemId, 'computer-use-item');
    assert.equal(accepted[0].turnId, nativeTurn);
  });

test('F320 a transient OAuth discovery connection failure admits a clean replacement without exposing input', async (t) => {
    const id = '87af1625-0b14-4b2e-8a38-02e43ed38635';
    const f = fixture({
      resumeThread: id,
      resumeFrames: [{ result: { thread: { id, cwd: member.cwd, modelProvider: 'openai' } } }],
      onAccountRead({ reply }) {
        if (f.starts.length === 1) f.processes[0].disconnect();
        else reply({ account: { type: 'chatgpt', email: 'fixture@example.invalid' }, userId: 'fixture-user',
          workspaceRouting: { chatgptAccountId: 'fixture-workspace' } });
      },
      onThreadRead({ reply }) {
        reply({ thread: { id, cwd: member.cwd, modelProvider: 'openai' } });
      },
    });
    t.after(() => f.stop());
    let accountGrants = 0;
    f.context.nativeRuntime.authorizeAccount = async () => { accountGrants++; return true; };
    f.context.nativeRuntime.replaceProcess = async (signal) => {
      assert.equal(f.processes[0].lifecycle.ended, true);
      return f.context.nativeRuntime.openProcess(f.starts[0].plan, signal);
    };
    const result = await f.actions.openSession({ ...member, resume: { nativeSessionId: id },
      nativePolicy: { sandbox: 'read-only', approvalPolicy: 'never' }, mcpPolicy: [] }, f.context);
    assert.ok(f.processes[0].writes.some(({ method }) => method === 'account/read'));
    assert.equal(result.ok, true);
    assert.equal(f.starts.length, 2);
    assert.equal(accountGrants, 1);
    assert.ok(f.processes[0].writes.every(({ method }) => !method?.startsWith('thread/')));
    assert.equal(f.processes[1].writes.find(({ method }) => method === 'thread/resume').params.threadId, id);
    assert.ok(f.processes.every(({ writes }) => !writes.some(({ method }) => method === 'turn/start')));
  });
