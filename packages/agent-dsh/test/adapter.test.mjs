import assert from 'node:assert/strict';
import { test } from 'node:test';
import plugin from '../src/adapter.mjs';
import { dshStdioFixture, textUpdate } from './dsh-stdio-fixture.mjs';

const open = { sessionId: 'host', instructions: 'identity' };
const input = { sessionId: 'host', invocationId: 'turn', prompt: 'new message' };

const actionsFor = (t) => {
  const worker = plugin.create().start();
  t.after(() => worker.stop());
  return worker.actions;
};

test('DSH local discovery preserves an inactive native ID without inventing activity', async (t) => {
  const actions = actionsFor(t);
  const signal = new AbortController().signal;
  const receipt = {
    sessions: [{ clientId: 'acp', sessionId: 'native', projectPath: 'G:/test', firstPrompt: '', lastActivityAt: 10, turnCount: null }],
    limited: false,
  };
  const context = {
    signal,
    nativeRuntime: { localSessions: {
      async list(limit, actualSignal) {
        assert.equal(limit, 2);
        assert.equal(actualSignal, signal);
        return receipt;
      },
      async inspect(sessionId, actualSignal) {
        assert.equal(sessionId, 'native');
        assert.equal(actualSignal, signal);
        return receipt.sessions[0];
      },
    } },
  };
  assert.deepEqual(await actions.listLocalSessions({ limit: 2 }, context), receipt);
  assert.deepEqual(await actions.inspectLocalSession({ sessionId: 'native' }, context), receipt.sessions[0]);
  await assert.rejects(actions.inspectLocalSession({ sessionId: 'native' }, { signal }), /unavailable/);
});

test('DSH append requires the negotiated active turn and emits native read and completion receipts', async (t) => {
  const actions = actionsFor(t);
  let endTurn;
  const notify = (send, type, fields = {}) =>
    send({ method: '_clowder/turn', params: { sessionId: 'native', type, nativeTurnId: 7, ...fields } });
  const { context } = dshStdioFixture({
    turnBridge: true,
    methods: {
      '_clowder/hello': ({ reply }) => reply({ protocol: 1, bridge: 'cat-cafe-dsh-turn', steer: true, nativeTurns: true }),
      'session/prompt': ({ send, reply, update }) => {
        notify(send, 'turn_started');
        notify(send, 'input_read', { deliveryId: 'native-initial' });
        endTurn = () => {
          update({ sessionUpdate: 'usage_update', used: 7427, size: 131072 });
          update(textUpdate('reply'));
          reply({ stopReason: 'end_turn' });
          setImmediate(() => {
            notify(send, 'usage', { nativeTurnId: 2, usage: { inputTokens: 10000 } });
            notify(send, 'usage', { usage: { inputTokens: 440, outputTokens: 16, totalTokens: 456, cacheReadTokens: 10, costUsd: 0.001 } });
            notify(send, 'turn_ended', { reason: 'completed' });
            // The wire notification can follow the terminal frame by another event-loop turn.
            setImmediate(() => {
              notify(send, 'input_read', { deliveryId: 'append' });
              notify(send, 'input_read', { deliveryId: 'append' });
            });
          });
        };
      },
      '_clowder/turn/steer': ({ params, send, reply }) => {
        assert.deepEqual(params, { sessionId: 'native', deliveryId: 'append', text: 'extra', expectedTurn: 7 });
        notify(send, 'input_read', { deliveryId: 'append', nativeTurnId: 2 });
        reply({ accepted: true, deliveryId: 'append', nativeTurnId: 7 });
      },
      '_clowder/turn/status': ({ params, reply }) => {
        assert.deepEqual(params, { sessionId: 'native', deliveryId: 'append' });
        reply({ state: 'read', nativeTurnId: 7 });
      },
    },
  });
  assert.equal(actions.describe().input.inspect, true);
  assert.equal((await actions.openSession(open, context)).inputAvailable, true);
  const turn = actions.startTurn({ ...input, initialDeliveryId: 'initial' }, context);
  assert.deepEqual((await turn.next()).value, { type: 'input_read', deliveryId: 'initial' });
  const delivery = { sessionId: 'host', invocationId: 'turn', deliveryId: 'append', text: 'extra', mode: 'append' };
  assert.deepEqual(await actions.input({ ...delivery, invocationId: 'stale' }, context), { status: 'turn_ended' });
  assert.deepEqual(await actions.input(delivery, context), { status: 'accepted' });
  assert.equal(await actions.inspectInput(delivery, context), 'accepted');
  endTurn();
  assert.deepEqual(await Array.fromAsync(turn), [
    { type: 'output', text: 'reply' },
    { type: 'input_read', deliveryId: 'append' },
    { type: 'input_completion', deliveryId: 'append', completed: true },
    { type: 'done', outcome: 'completed', messageUsage: {
      inputTokens: 440, outputTokens: 16, totalTokens: 456, cacheReadTokens: 10, costUsd: 0.001,
      contextUsedTokens: 7427, contextWindowSize: 131072,
    } },
  ]);
});

for (const status of ['accepted', 'rejected', 'unknown']) {
  test(`DSH settles a pending ${status} append after native end without replay`, { timeout: 5_000 }, async (t) => {
    const actions = actionsFor(t);
    const handoff = Promise.withResolvers();
    let endTurn;
    const notify = (send, type, fields = {}) =>
      send({ method: '_clowder/turn', params: { sessionId: 'native', type, nativeTurnId: 7, ...fields } });
    const { context, requests } = dshStdioFixture({
      turnBridge: true,
      methods: {
        '_clowder/hello': ({ reply }) => reply({ protocol: 1, bridge: 'cat-cafe-dsh-turn', steer: true, nativeTurns: true }),
        'session/prompt': ({ send, reply, update }) => {
          notify(send, 'turn_started');
          notify(send, 'input_read', { deliveryId: 'native-initial' });
          endTurn = () => {
            update(textUpdate('reply'));
            reply({ stopReason: 'end_turn' });
            notify(send, 'turn_ended', { reason: 'completed' });
          };
        },
        '_clowder/turn/steer': ({ reply }) => handoff.resolve(reply),
        '_clowder/turn/status': ({ reply }) => reply({ state: 'accepted', nativeTurnId: 7 }),
      },
    });
    assert.equal((await actions.openSession(open, context)).inputAvailable, true);
    const turn = actions.startTurn({ ...input, initialDeliveryId: 'initial' }, context);
    assert.deepEqual((await turn.next()).value, { type: 'input_read', deliveryId: 'initial' });
    const delivery = { sessionId: 'host', invocationId: 'turn', deliveryId: 'append', text: 'extra', mode: 'append' };
    const accepted = actions.input(delivery, context);
    const nativeReply = await handoff.promise;
    endTurn();
    assert.deepEqual((await turn.next()).value, { type: 'output', text: 'reply' });
    let settled = false;
    const receipts = Array.fromAsync(turn).then((events) => {
      settled = true;
      return events;
    });
    await new Promise(setImmediate);
    assert.equal(settled, false, 'completion cannot race ahead of the matching native handoff receipt');
    nativeReply(status === 'rejected'
      ? { accepted: false, reason: 'provider_rejected' }
      : { accepted: true, nativeTurnId: 7, deliveryId: status === 'accepted' ? 'append' : 'foreign' });
    assert.equal((await accepted).status, status);
    assert.deepEqual(await receipts, [
      ...(status === 'rejected' ? [] : [{ type: 'input_completion', deliveryId: 'append', completed: false }]),
      { type: 'done', outcome: 'completed' },
    ]);
    assert.equal(requests.filter(([method]) => method === '_clowder/turn/steer').length, 1);
  });
}

for (const { transportFailure, nativeEnd } of [
  { transportFailure: true, nativeEnd: true },
  { transportFailure: false, nativeEnd: true },
  { transportFailure: false, nativeEnd: false },
]) {
  test(`DSH closes append with exact receipts on prompt loss (failure=${transportFailure}, endEvent=${nativeEnd})`, async (t) => {
    const actions = actionsFor(t);
    const consoleEvent = (type, fields = {}) => ({
      kind: 'dsh_turn', event: { sessionId: 'native', nativeTurnId: 7, type, ...fields },
    });
    const acp = {
      async open() { return { ok: true, nativeSessionId: 'native', inputAvailable: true }; },
      async input({ deliveryId }) { return { accepted: true, deliveryId, nativeTurnId: 7 }; },
      async *prompt() {
        yield consoleEvent('turn_started');
        yield consoleEvent('input_read', { deliveryId: 'native-initial' });
        yield consoleEvent('input_read', { deliveryId: 'append' });
        if (nativeEnd) yield consoleEvent('turn_ended', { reason: 'completed' });
        if (transportFailure) throw Error('native prompt transport closed');
      },
    };
    const context = { nativeRuntime: { acp }, signal: t.signal };
    assert.equal((await actions.openSession(open, context)).inputAvailable, true);
    const turn = actions.startTurn({ ...input, initialDeliveryId: 'initial' }, context);
    assert.deepEqual((await turn.next()).value, { type: 'input_read', deliveryId: 'initial' });
    assert.equal((await actions.input({
      sessionId: 'host', invocationId: 'turn', deliveryId: 'append', text: 'extra', mode: 'append',
    }, context)).status, 'accepted');
    assert.deepEqual((await turn.next()).value, { type: 'input_read', deliveryId: 'append' });
    assert.deepEqual((await turn.next()).value, { type: 'input_completion', deliveryId: 'append', completed: nativeEnd });
    assert.deepEqual(await actions.input({
      sessionId: 'host', invocationId: 'turn', deliveryId: 'late', text: 'late', mode: 'append',
    }, context), { status: 'turn_ended' });
    if (transportFailure) await assert.rejects(turn.next(), /native prompt transport closed/);
    else assert.deepEqual(await Array.fromAsync(turn), [{ type: 'done', outcome: 'failed' }]);
  });
}

test('DSH classifies native resume failure without exposing details or starting a new session', async (t) => {
  const actions = actionsFor(t);
  const { context, requests, terminated } = dshStdioFixture({
    methods: {
      'session/resume': ({ fail }) => fail({
        code: -32603, message: 'native failure',
        data: { details: 'EBUSY: C:/synthetic-private/old-session.jsonl' },
      }),
    },
  });
  assert.deepEqual(await actions.openSession({ ...open, resume: { nativeSessionId: 'old-id' } }, context), {
    ok: false, code: 'failed', reason: 'dsh_resume_file_access: 无法打开原会话文件，已保留原历史。',
  });
  assert.deepEqual(requests.map(([method]) => method), ['initialize', 'session/resume']);
  assert.equal(requests[1][1].sessionId, 'old-id');
  assert.deepEqual(terminated, ['host']);
});

test('DSH does not open a native process when the Host rejects startup preparation', async (t) => {
  const actions = actionsFor(t);
  const { context, requests } = dshStdioFixture({
    prepare() {
      throw new Error('desktop startup denied');
    },
  });
  const openProcess = t.mock.method(context.nativeRuntime, 'openProcess');
  await assert.rejects(actions.openSession(open, context), /desktop startup denied/);
  assert.equal(openProcess.mock.callCount(), 0);
  assert.deepEqual(requests, []);
});

test('DSH prepares startup identity and sends only the admitted user prompt', async (t) => {
  const actions = actionsFor(t);
  const { context, requests } = dshStdioFixture({
    prepare: (coordinates) => assert.deepEqual(coordinates, {
      hostSessionId: 'host', resumeNativeSessionId: 'native', instructions: 'identity',
    }),
    authorizeTurn: async (coordinates) => {
      assert.deepEqual(coordinates, { hostSessionId: 'host', nativeSessionId: 'native', prompt: 'new message' });
      assert.equal(requests.some(([method]) => method === 'session/prompt'), false);
      return { ok: true };
    },
    methods: {
      'session/prompt': ({ params, update, reply }) => {
        assert.deepEqual(params, { sessionId: 'native', prompt: [{ type: 'text', text: 'new message' }] });
        update({ sessionUpdate: 'tool_call', toolCallId: 'read', title: 'read_file', rawInput: { path: 'notes.txt' } });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'read', status: 'completed', rawOutput: 'fixtures' });
        update(textUpdate('reply'));
        update({ sessionUpdate: 'usage_update', used: 12, size: 50 });
        reply({ stopReason: 'end_turn', usage: {
          inputTokens: 120, lastTurnInputTokens: 8, cachedReadTokens: 10, cachedWriteTokens: 11, rejectedField: 99,
        } });
      },
    },
  });
  assert.equal(actions.quota, undefined);
  assert.deepEqual(await actions.openSession({ ...open, resume: { nativeSessionId: 'native' } }, context), {
    ok: true, inputAvailable: false, binding: { state: 'bound', nativeSessionId: 'native' },
  });
  assert.deepEqual(await Array.fromAsync(actions.startTurn(input, context)), [
    { type: 'tool_call', callId: 'read', name: 'read_file', input: { path: 'notes.txt' } },
    { type: 'tool_result', callId: 'read', status: 'ok', output: 'fixtures' },
    { type: 'output', text: 'reply' },
    { type: 'done', outcome: 'completed', messageUsage: {
      inputTokens: 120, lastTurnInputTokens: 8, cacheReadTokens: 10, cacheCreationTokens: 11,
      contextUsedTokens: 12, contextWindowSize: 50,
    } },
  ]);
});

test('DSH reports unavailable resume routes without opening a replacement or exposing provider details', async (t) => {
  const actions = actionsFor(t);
  for (const [data, code, reason] of [
    [{ details: 'no adapter registered for provider "old-private"' }, 'resume_unavailable', 'dsh_resume_provider_unavailable'],
    [{ details: 'pi-ai provider "old-private" has no configured model "retired"' }, 'resume_unavailable', 'dsh_resume_model_unavailable'],
    [{ reason: 'session_not_found' }, 'resume_unavailable'],
    [{ details: 'EACCES: old-private' }, 'failed', 'dsh_resume_file_access'],
    [{ details: 'other old-private error' }, 'failed', 'dsh_resume_unclassified'],
  ]) {
    for (const onUnavailable of ['fail', 'start_new']) {
      const { context, requests, terminated } = dshStdioFixture({
        methods: {
          'session/resume': ({ fail }) => fail({ code: -32603, message: 'Internal error', data }),
        },
      });
      const result = await actions.openSession({ ...open, resume: { nativeSessionId: 'old', onUnavailable } }, context);
      assert.equal(result.ok, false);
      assert.equal(result.code, code);
      assert.equal(result.reason?.split(':')[0], reason);
      assert.doesNotMatch(result.reason ?? '', /old-private/);
      assert.deepEqual(requests.map(([method]) => method), ['initialize', 'session/resume']);
      assert.deepEqual(terminated, ['host']);
    }
  }
});

test('DSH releases a wrong resume binding and rejects an unknown native stop reason', async (t) => {
  const actions = actionsFor(t);
  const { context, requests, terminated } = dshStdioFixture({
    nativeId: 'actual',
    methods: {
      'session/prompt': ({ update, reply }) => {
        update(textUpdate('prefix'));
        reply({ stopReason: 'future_stop_reason' });
      },
    },
  });
  assert.equal((await actions.openSession({ ...open, resume: { nativeSessionId: 'other' } }, context)).code, 'resume_unavailable');
  assert.deepEqual(terminated, ['host']);
  assert.deepEqual(requests.map(([method]) => method), ['initialize', 'session/resume']);
  assert.equal((await actions.openSession(open, context)).ok, true);
  assert.deepEqual(await Array.fromAsync(actions.startTurn(input, context)), [
    { type: 'output', text: 'prefix' }, { type: 'done', outcome: 'failed' },
  ]);
});

test('DSH ends an explicitly rejected prompt, then releases its writer and resumes only the original native ID', async (t) => {
  const actions = actionsFor(t);
  const prompts = [];
  const { context, requests, terminated } = dshStdioFixture({
    methods: {
      'session/prompt': ({ params, fail, update, reply }) => {
        prompts.push(params.prompt[0].text);
        if (prompts.length === 1) {
          fail({ code: -32603, message: 'private native details', data: { details: '429 rate limit exceeded; C:/fixture/private.jsonl' } });
          return;
        }
        assert.deepEqual(terminated, ['host']);
        update(textUpdate('same native history'));
        reply({ stopReason: 'end_turn' });
      },
    },
  });
  assert.deepEqual(await actions.openSession({ ...open, resume: { nativeSessionId: 'native' } }, context), {
    ok: true, inputAvailable: false, binding: { state: 'bound', nativeSessionId: 'native' },
  });
  assert.deepEqual(await Array.fromAsync(actions.startTurn(input, context)), [
    { type: 'error', code: 'dsh_prompt_rate_limited', message: 'DeepSeek Harness provider rate limit reached', disposition: 'terminal' },
    { type: 'done', outcome: 'failed', errorCode: 'dsh_prompt_rate_limited' },
  ]);
  assert.deepEqual(prompts, ['new message']);
  assert.deepEqual(await Array.fromAsync(actions.startTurn({ ...input, invocationId: 'next', prompt: 'follow-up' }, context)), [
    { type: 'output', text: 'same native history' },
    { type: 'done', outcome: 'completed' },
  ]);
  assert.deepEqual(prompts, ['new message', 'follow-up']);
  assert.deepEqual(requests.map(([method]) => method), [
    'initialize', 'session/resume', 'session/prompt', 'initialize', 'session/resume', 'session/prompt',
  ]);
  assert.deepEqual(requests.filter(([method]) => method === 'session/resume').map(([, { sessionId }]) => sessionId), [
    'native', 'native',
  ]);
  await actions.release(open);
  assert.deepEqual(terminated, ['host', 'host']);
});

test('DSH never completes a prompt that loses the native pipe before a terminal response', async (t) => {
  const actions = actionsFor(t);
  const { context } = dshStdioFixture({ methods: { 'session/prompt': ({ stdout }) => stdout.end() } });
  assert.equal((await actions.openSession(open, context)).ok, true);
  await assert.rejects(Array.fromAsync(actions.startTurn(input, context)), /ACP pipe closed/);
});

test('DSH does not settle a prompt from an unmatched or malformed native error', async (t) => {
  for (const [handle, expected] of [
    [({ send, stdout }) => {
      send({ id: 100, error: { code: -32603, message: 'wrong request' } });
      stdout.end();
    }, /ACP pipe closed/],
    [({ fail }) => fail({ code: -32603 }), /ACP request rejected/],
    [({ id, send }) => send({ id, method: null, error: { code: -32603, message: 'mixed request frame' } }), /ACP request rejected/],
    [({ id, send }) => send({ id, params: {}, error: { code: -32603, message: 'mixed parameters' } }), /ACP request rejected/],
  ]) {
    const actions = actionsFor(t);
    const { context } = dshStdioFixture({ methods: { 'session/prompt': handle } });
    assert.equal((await actions.openSession(open, context)).ok, true);
    await assert.rejects(Array.fromAsync(actions.startTurn(input, context)), expected);
  }
});

test('DSH rejects missing grants and a refused turn before sending a native prompt', async (t) => {
  const actions = actionsFor(t);
  const { context, requests } = dshStdioFixture({ authorizeTurn: async () => ({ ok: false }) });
  const { prepare, openProcess } = context.nativeRuntime;
  for (const nativeRuntime of [undefined, { prepare }, { openProcess }]) {
    assert.equal((await actions.openSession(open, { ...context, nativeRuntime })).ok, false);
  }
  assert.deepEqual(requests, []);
  assert.equal((await actions.openSession(open, context)).ok, true);
  await assert.rejects(Array.fromAsync(actions.startTurn(input, {
    ...context, nativeRuntime: { prepare, openProcess },
  })), /session unavailable/);
  await assert.rejects(Array.fromAsync(actions.startTurn(input, context)), /turn not authorized/);
  assert.deepEqual(requests.map(([method]) => method), ['initialize', 'session/new']);
});

test('DSH refuses native tool permissions even during an admitted prompt', async (t) => {
  const actions = actionsFor(t);
  const options = [
    { optionId: 'allow', kind: 'allow_once' },
    { optionId: 'refuse', kind: 'reject_once' },
  ];
  const { context, responses } = dshStdioFixture({
    methods: {
      'session/prompt': ({ update, reply, send }) => {
        send({ id: 81, method: 'session/request_permission', params: { options } });
        send({ id: 82, method: 'session/request_permission', params: { options: options.slice(0, 1) } });
        update(textUpdate('reply'));
        reply({ stopReason: 'end_turn' });
      },
    },
  });
  assert.equal((await actions.openSession(open, context)).ok, true);
  assert.equal((await Array.fromAsync(actions.startTurn(input, context))).at(-1).outcome, 'completed');
  assert.deepEqual(responses.map(({ id, result }) => [id, result.outcome]), [
    [81, { outcome: 'selected', optionId: 'refuse' }],
    [82, { outcome: 'cancelled' }],
  ]);
});

test('DSH cancels only the requested turn and never completes it successfully', async (t) => {
  const actions = actionsFor(t);
  const { context, requests } = dshStdioFixture({
    methods: {
      'session/prompt': ({ update }) => update(textUpdate('prefix')),
      'session/cancel': () => {},
    },
  });
  assert.equal((await actions.openSession(open, context)).ok, true);
  const turn = actions.startTurn(input, context);
  assert.deepEqual((await turn.next()).value, { type: 'output', text: 'prefix' });
  assert.deepEqual(await actions.cancel({ sessionId: 'host', invocationId: 'stale' }, context), { ok: false, code: 'turn_ended' });
  assert.equal(requests.some(([method]) => method === 'session/cancel'), false);
  assert.deepEqual(await actions.cancel(input, context), { ok: true });
  assert.deepEqual(await Array.fromAsync(turn), [{ type: 'done', outcome: 'cancelled' }]);
  assert.deepEqual(requests.filter(([method]) => method === 'session/cancel'), [
    ['session/cancel', { sessionId: 'native' }],
  ]);
});

test('model catalog keeps the ACP provider/model key distinct from the visible name', () => {
  const { actions } = plugin.create().start();
  const values = ['alpha', 'beta'].map((id) => ({
    id, models: [{ id: 'flash', label: 'Flash' }],
  }));
  const response = actions.catalog({ provider: 'alpha', model: 'flash', providers: values });
  assert.deepEqual(response.models, [
    { value: '["alpha","flash"]', label: 'Flash · alpha' },
    { value: '["beta","flash"]', label: 'Flash · beta' },
  ]);
  assert.equal(response.defaultModel, response.models[0].value);
  assert.equal(response.defaultModelLabel, response.models[0].label);
  assert.equal(actions.catalog({ providers: [] }).status, 'unavailable');
});

test('the installed adapter labels array and serialized saved routes without promoting a removed choice', () => {
  const { actions } = plugin.create().start();
  for (const savedModel of [['owner', 'old'], ' ["owner", "old"] ']) {
    const catalog = actions.catalog({ providers: [], savedModel });
    assert.deepEqual(catalog.models, []);
    assert.equal(catalog.selectedModel, typeof savedModel === 'string' ? savedModel : JSON.stringify(savedModel));
    assert.equal(catalog.selectedModelLabel, 'old · owner');
    assert.equal(catalog.defaultModel, undefined);
  }
});

test('opaque JSON in model names never becomes human-readable catalog text', () => {
  const { actions } = plugin.create().start();
  const savedModel = ' {"provider":"retired","model":"old"} ';
  const result = actions.catalog({
    savedModel,
    providers: [{id:'owner',models:[{id:'flash',label:'{"legacy":"value"}'}]}],
  });
  assert.equal(result.models[0].label, 'flash · owner');
  assert.equal(result.models[0].value, '["owner","flash"]');
  assert.equal(result.selectedModelLabel, undefined);
  assert.equal(actions.catalog({providers:[], savedModel:{provider:'legacy'}}).selectedModelLabel, undefined);
});

test('DSH worker keeps the exact CLI identity under the Host-owned ACP transport', async (t) => {
  const actions = actionsFor(t);
  const calls = [];
  const acp = {
    async open(input) {
      calls.push(['open', input]);
      return { ok: true, nativeSessionId: 'original' };
    },
    async *stream() {
      yield { kind: 'update', update: { sessionId: 'original', update: textUpdate('portable reply') } };
      yield { kind: 'terminal', stopReason: 'end_turn', finalResponse: true };
    },
    async prompt(input) {
      calls.push(['prompt', input]);
      return this.stream();
    },
    async release(id) { calls.push(['release', id]); },
  };
  const context = { nativeRuntime: { acp }, signal: new AbortController().signal };
  assert.deepEqual(await actions.openSession({ ...open, resume: { nativeSessionId: 'original' } }, context), {
    ok: true, inputAvailable: false, binding: { state: 'bound', nativeSessionId: 'original' },
  });
  assert.deepEqual(await Array.fromAsync(actions.startTurn(input, context)), [
    { type: 'output', text: 'portable reply' }, { type: 'done', outcome: 'completed' },
  ]);
  await actions.release(open, context);
  assert.deepEqual(calls, [
    ['open', { hostSessionId: 'host', resumeNativeSessionId: 'original' }],
    ['prompt', { hostSessionId: 'host', prompt: 'new message' }],
    ['release', 'host'],
  ]);
});


test('DSH confirmed prompt failures preserve credential, capacity, and MCP causes without raw diagnostics', async (t) => {
  const missing = (route) =>
    'Internal error: turn failed: llm-pi-ai: no credential for provider route "' +
    route + '"; its profile resolves CUSTOM_ACP_API_KEY, which is not set';
  const cases = [
    { code: -32603, message: missing('mcp-gateway'), expected: 'credential_missing', named: 'mcp-gateway' },
    { code: -32603, message: missing('capacity-prod'), expected: 'credential_missing', named: 'capacity-prod' },
    { code: -32603, message: missing('sk-proj-' + 'a'.repeat(40)), expected: 'credential_missing' },
    { code: -32603, message: missing('x'.repeat(200) + 'sk-ant-api03-' + 'z'.repeat(60)), expected: 'credential_missing' },
    { code: -32603, message: 'llm-deepseek: no API key for provider route "deepseek-official"; store DEEPSEEK_API_KEY through the credentials service', expected: 'credential_missing', named: 'deepseek-official' },
    { code: -32603, message: 'MCP server error: no API key for provider route "search-provider"', expected: 'mcp_pollution' },
    { code: -32000, message: 'Provider capacity exhausted', expected: 'model_capacity' },
    { code: -32603, message: 'upstream returned 401 Unauthorized', expected: 'dsh_prompt_permission_denied' },
    { code: -32603, message: 'upstream returned 429 Too Many Requests', expected: 'dsh_prompt_rate_limited' },
    { code: -32603, message: 'upstream returned 403 Forbidden', expected: 'dsh_prompt_permission_denied' },
    { code: -32603, message: 'Internal error: turn failed: something else went wrong', expected: 'dsh_prompt_rejected' },
    { code: -32603, message: missing('provider capacity'), expected: 'credential_missing' },
    { code: -32603, message: missing('A'.repeat(5000) + '\\nINJECTED'), expected: 'credential_missing' },
    { code: -32603, message: missing('long-reference').replace('CUSTOM_ACP_API_KEY', 'B'.repeat(5000)), expected: 'credential_missing', longReference: true },
  ];
  for (const { code, message, expected, named, longReference } of cases) {
    const actions = actionsFor(t);
    const { context, requests } = dshStdioFixture({
      methods: {
        'session/prompt': ({ fail }) => fail({
          code, message,
          data: { diagnostics: 'private MCP capacity metadata fixture-token' },
        }),
      },
    });
    assert.equal((await actions.openSession(open, context)).ok, true);
    const [error, done] = await Array.fromAsync(actions.startTurn(input, context));
    assert.equal(error.code, expected);
    assert.equal(done.errorCode, expected);
    assert.equal(done.outcome, 'failed');
    assert.doesNotMatch(error.message, /fixture-token|sk-proj-|sk-ant-api03-|private MCP capacity metadata/);
    assert.ok(error.message.length < 4000);
    assert.doesNotMatch(error.message, /INJECTED|BBBBBBBB|AAAAAAAA/);
    if (named) assert.ok(error.message.includes(named));
    if (expected === 'credential_missing') {
      if (!longReference) assert.match(error.message, /(?:CUSTOM_ACP_API_KEY|DEEPSEEK_API_KEY)/);
      assert.match(error.message, /^credential_missing:/);
      assert.match(error.message, /引用名称/);
      assert.doesNotMatch(error.message, /改成|换成|改为|alias/i);
    }
    assert.equal(requests.filter(([method]) => method === 'session/prompt').length, 1);
    await actions.release(open, context);
  }
});
