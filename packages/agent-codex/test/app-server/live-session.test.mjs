import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PassThrough } from 'node:stream';
import plugin from '../../src/app-server/index.mjs';
import { AppServerRejection } from '../../src/app-server/app-server-rpc.mjs';
import { runLiveSession } from '../../src/app-server/live-session.mjs';

test('keeps the same App Server live after the first turn, handles owner text and stops on exact completion', async () => {
  const sent = [];
  const receipts = [];
  const observed = [];
  const childRecords = [];
  const attached = Promise.withResolvers();
  const ended = Promise.withResolvers();
  let onEvent;
  let onBoundary;
  let closed = false;
  let startedTurns = 0;
  const cancelledContext = new AbortController();
  const scope = { hostSessionId: 'host', nativeSessionId: 'native' };
  const rpc = {
    subscribe(fn) {
      onEvent = fn;
      return () => { onEvent = undefined; };
    },
    async request(method, params) {
      sent.push([method, params]);
      if (method === 'thread/read') {
        assert.equal(params.threadId, 'linked-child');
        return {};
      }
      assert.equal(params.threadId, scope.nativeSessionId);
      if (method === 'turn/start') {
        if (params.input[0].text === 'provider refusal')
          throw new AppServerRejection({ code: -32603, message: 'native refused' });
        return { turn: { id: 'turn-' + ++startedTurns } };
      }
      if (method === 'turn/steer') return { turnId: 'foreign-acknowledgement' };
      if (method === 'thread/realtime/start') {
        onEvent({ method: 'thread/realtime/sdp', params: { threadId: 'foreign', sdp: 'foreign' } });
        onEvent({ method: 'thread/realtime/sdp', params: { threadId: 'native', sdp: 'verified' } });
      }
      if (method === 'turn/interrupt')
        onEvent({ method: 'turn/completed', params: { threadId: 'native', turn: { id: params.turnId } } });
      return {};
    },
    async close() { closed = true; },
  };
  const live = {
    async authorizeStart(actual) {
      assert.deepEqual(actual, scope);
      return true;
    },
    async attachAndHold(actual, peer) {
      assert.deepEqual(actual, scope);
      attached.resolve(peer);
      await ended.promise;
    },
    async observe(event) { observed.push(event); },
    async observeSubexecution(event) { childRecords.push(event); },
    async atSafeBoundary(kind) { await onBoundary?.(kind); },
    async prepareInput(input) {
      if (input.text === 'cancel after prepare') cancelledContext.abort();
      return input.kind === 'text'
        ? { requestId: 'owner-text', message: input.text }
        : { requestId: 'host-context', message: 'host-trigger', applicationContext: input.text };
    },
    async settleInput(result) { receipts.push(result); },
  };
  const controller = new AbortController();
  const generator = runLiveSession({
    rpc, scope, live, signal: controller.signal,
    invocationId: 'live-invocation',
    initialTurn: { threadId: 'native', input: [{ type: 'text', text: 'bootstrap' }] },
  });
  assert.deepEqual((await generator.next()).value, { type: 'native_bound', nativeSessionId: 'native' });
  const done = generator.next();
  const peer = await attached.promise;
  await assert.rejects(peer.request('thread/realtime/start', { threadId: 'foreign' }), /outside the attached/);
  await assert.rejects(peer.request('thread/delete', { threadId: 'native' }), /outside the attached/);
  await assert.rejects(peer.submitContextAtBoundary('context', ['source'], 'meeting_context', controller.signal,
    async () => true), /outside a safe boundary/);
  await peer.request('thread/realtime/start', { threadId: 'native' });
  const firstTurnEnded = Promise.withResolvers();
  onBoundary = async (kind) => {
    if (kind !== 'turn_complete') return;
    await assert.rejects(peer.submitContextAtBoundary('idle owner voice', ['source'], 'owner_voice_context',
      controller.signal, async () => true), /requires an active native turn/);
    firstTurnEnded.resolve();
  };
  onEvent({ method: 'item/started', params: { threadId: 'native', turnId: 'turn-1', item: {
    type: 'subAgentActivity', kind: 'started', id: 'activity-1', agentThreadId: 'linked-child', agentPath: '/root/aux',
  } } });
  onEvent({ method: 'turn/started', params: { threadId: 'linked-child', turn: { id: 'child-turn' } } });
  onEvent({ method: 'turn/completed', params: { threadId: 'native', turn: { id: 'turn-1' } } });
  await firstTurnEnded.promise;
  assert.deepEqual(await peer.request('turn/interrupt', { threadId: 'native', turnId: 'turn-1' }), {});
  await assert.rejects(peer.request('turn/interrupt', { threadId: 'native', turnId: 'unverified' }), /outside the attached/);
  assert.ok(!sent.some(([method]) => method === 'turn/interrupt'));
  assert.equal(closed, false);
  assert.equal(sent.filter(([method]) => method === 'turn/start').length, 1);
  assert.deepEqual(await peer.submitText('provider refusal', 'refused-message'), { outcome: 'rejected' });
  assert.equal(await peer.submitText('owner text', 'stored-message'), 'turn-2');
  onEvent({ method: 'item/completed', params: { threadId: 'linked-child', turnId: 'child-turn', item: {
    type: 'agentMessage', id: 'child-output', text: 'admitted child result', phase: 'final_answer',
  } } });
  onEvent({ method: 'item/completed', params: { threadId: 'unlinked-child', turnId: 'child-turn', item: {
    type: 'agentMessage', id: 'untrusted', text: 'foreign result', phase: 'final_answer',
  } } });
  onEvent({ method: 'turn/completed', params: { threadId: 'linked-child', turn: { id: 'child-turn', status: 'completed' } } });

  const contextAccepted = Promise.withResolvers();
  onBoundary = async (kind) => {
    if (kind !== 'idle') return;
    await assert.rejects(peer.submitContextAtBoundary('revoked', ['source'], 'meeting_context', controller.signal,
      async () => false), /authority changed/);
    await assert.rejects(peer.submitContextAtBoundary('foreign receipt', ['source'], 'owner_voice_context',
      controller.signal, async () => true), /acceptance identity unavailable/);
    const beforeCancel = sent.length;
    await assert.rejects(peer.submitContextAtBoundary('cancel after prepare', ['source'], 'owner_voice_context',
      cancelledContext.signal, async () => true), { name: 'AbortError' });
    assert.equal(sent.length, beforeCancel);
    contextAccepted.resolve();
  };
  await peer.wakeBoundary();
  await contextAccepted.promise;
  const finalTurn = Promise.withResolvers();
  onBoundary = (kind) => {
    if (kind === 'turn_complete') finalTurn.resolve();
  };
  await peer.request('thread/realtime/stop', { threadId: 'native' });
  await peer.request('turn/interrupt', { threadId: 'native', turnId: 'turn-2' });
  await finalTurn.promise;
  ended.resolve();
  assert.deepEqual((await done).value, { type: 'done', outcome: 'completed' });
  assert.equal((await generator.next()).done, true);
  assert.equal(closed, true);
  assert.deepEqual(receipts, [
    { requestId: 'host-context', outcome: 'error' },
    { requestId: 'owner-text', outcome: 'rejected' },
    { requestId: 'owner-text', outcome: 'accepted', nativeTurnId: 'turn-2' },
    { requestId: 'host-context', outcome: 'error' },
    { requestId: 'host-context', outcome: 'cancelled' },
  ]);
  assert.equal(observed.filter((x) => x.method === 'thread/realtime/sdp').length, 1);
  assert.deepEqual(childRecords.map(({ stage, rootTurnId, subexecutionId }) => [stage, rootTurnId, subexecutionId]), [
    ['started', 'turn-1', 'linked-child'], ['started', 'turn-1', 'linked-child'],
    ['message', 'turn-1', 'linked-child'], ['completed', 'turn-1', 'linked-child'],
  ]);
  assert.equal(childRecords[2].content, 'admitted child result');
  assert.ok(childRecords.every(({ invocationId, kind }) => invocationId === 'live-invocation' && kind === 'subexecution'));
  assert.ok(!observed.some(({ params }) => params.threadId === 'linked-child'));
  assert.ok(sent.some(([method, params]) => method === 'turn/start' && params.clientUserMessageId === 'stored-message'));
  assert.ok(!sent.some(([, params]) => params.input?.[0]?.text === 'revoked'));
});

test('the registered adapter requires exact Live authority and inventories it before the first turn', async t => {
  const threadId = 'e91ef225-2806-4243-a769-000000000001';
  const cwd = 'G:/fixture';
  for (const trust of ['mismatch', 'verified']) {
    await t.test(trust, async t => {
      const calls = [];
      const stdout = new PassThrough(), stderr = new PassThrough();
      const exit = new PassThrough({ objectMode: true });
      const send = (value) => stdout.write(JSON.stringify(value) + '\n');
      const close = async () => { if (!stdout.writableEnded) { stdout.end(); stderr.end(); exit.end({ code: 0, signal: null }); } };
      const adapter = plugin.create().start();
      t.after(() => adapter.stop());
      const process = { stdout, stderr, exit, terminate: close, endInput: close,
        async write(bytes) {
          const incoming = JSON.parse(Buffer.from(bytes).toString('utf8'));
          const { id, method, params } = incoming;
          calls.push(incoming);
          const reply = (result) => send({ id, result });
          if (method === 'initialize') reply({ userAgent: 'clowder-ai/0.173.0 (Windows)' });
          if (method === 'account/read')
            reply({ userId: 'test', account: { type: 'chatgpt' }, workspaceRouting: { chatgptAccountId: 'test-workspace' } });
          if (method === 'thread/start') reply({ thread: { id: threadId, cwd, modelProvider: 'openai' } });
          if (method === 'mcpServerStatus/list') reply({ data: [{
            name: trust === 'verified' ? 'scoped-live-mcp' : 'ambient-mcp', runtimeStatus: 'connected', tools: {},
          }], nextCursor: null });
          if (method === 'turn/start') reply({ turn: { id: 'native-turn', status: 'inProgress' } });
          if (method === 'thread/realtime/start') reply({ accepted: true });
          if (method === 'turn/interrupt') {
            reply({});
            send({ method: 'turn/completed', params: { threadId, turn: { id: params.turnId, status: 'interrupted' } } });
          }
        },
      };
      const signal = new AbortController().signal;
      const input = { sessionId: 'live-registered-host', cwd, model: 'test-model', liveMcpServers: ['scoped-live-mcp'],
        nativePolicy: { sandbox: 'read-only', approvalPolicy: 'never' } };
      const opened = await adapter.actions.openSession(input, { signal, nativeRuntime: {
        openProcess: async () => process, authorizeAccount: async () => true,
      } });
      assert.deepEqual(opened, { ok: true, binding: { state: 'bound', nativeSessionId: threadId } });
      const prompt = { sessionId: input.sessionId, invocationId: input.sessionId, prompt: 'initial call' };
      assert.equal((await Array.fromAsync(adapter.actions.startTurn(prompt, { signal }))).at(-1).outcome, 'failed');
      const attached = Promise.withResolvers();
      const ended = Promise.withResolvers();
      const terminal = Promise.withResolvers();
      const live = {
        async authorizeStart(scope) {
          assert.deepEqual(scope, { hostSessionId: input.sessionId, nativeSessionId: threadId });
          return true;
        },
        async attachAndHold(scope, peer) {
          assert.deepEqual(scope, { hostSessionId: input.sessionId, nativeSessionId: threadId });
          attached.resolve(peer);
          await ended.promise;
        },
        async observe(event) { if (event.method === 'turn/completed') terminal.resolve(); },
        async atSafeBoundary() {},
      };
      const stream = adapter.actions.startTurn(prompt, { signal, nativeRuntime: { live } });
      if (trust === 'mismatch') {
        assert.deepEqual(await Array.fromAsync(stream), [{
          type: 'done', outcome: 'failed', errorCode: 'codex_mcp_inventory_mismatch',
        }]);
        assert.ok(!calls.some(({ method }) => method === 'turn/start'));
        return;
      }
      assert.deepEqual((await stream.next()).value, { type: 'native_bound', nativeSessionId: threadId });
      const draining = stream.next();
      const peer = await attached.promise;
      assert.deepEqual(await peer.request('thread/realtime/start', { threadId }), { accepted: true });
      assert.equal((await adapter.actions.input({ ...prompt, deliveryId: 'ordinary-input', text: 'wrong surface' })).status,
        'rejected');
      await peer.request('turn/interrupt', { threadId, turnId: 'native-turn' });
      await terminal.promise;
      ended.resolve();
      assert.deepEqual((await draining).value, { type: 'done', outcome: 'completed' });
      assert.equal((await stream.next()).done, true);
      assert.equal(calls.filter(({ method }) => method === 'turn/start').length, 1);
    });
  }
});
