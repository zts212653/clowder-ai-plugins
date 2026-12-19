import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture, member, nativeThread, nativeTurn, signal, turn } from './fixture.mjs';

const nativeGreeting = [false, true].map(complete => ({
  type: 'output', text: '你好，猫',
  message: { nativeId: 'one', nativeTurnId: nativeTurn, channel: 'unknown', complete, textMode: complete ? 'replace' : 'append' },
}));

test('starts through the Host port, filters foreign frames, and cold resumes the same native thread', async (t) => {
  const f = fixture();
  t.after(() => f.stop());
  assert.deepEqual(await f.actions.openSession({ ...member, model: 'first', effort: 'low' }, f.context), {
    ok: true, binding: { state: 'bound', nativeSessionId: nativeThread },
  });
  assert.deepEqual(f.starts[0].plan, { hostSessionId: member.sessionId, args: ['app-server'] });
  const writes = f.processes[0].writes;
  assert.deepEqual(writes.slice(0, 4).map((message) => message.method), ['initialize', 'initialized', 'config/read', 'thread/start']);
  assert.deepEqual(writes[2].params, { cwd: member.cwd, includeLayers: false });
  assert.equal(writes[3].params.developerInstructions, member.instructions);
  assert.equal(writes[3].params.sandbox, 'read-only');
  assert.equal(writes[3].params.approvalPolicy, 'never');
  assert.deepEqual(await Array.fromAsync(f.actions.startTurn({ ...turn, model: 'next', effort: 'high' }, f.context)), [
    { type: 'native_bound', nativeSessionId: nativeThread },
    ...nativeGreeting,
    { type: 'done', outcome: 'completed' },
  ]);
  assert.deepEqual(writes[4].params, {
    threadId: nativeThread,
    input: [{ type: 'text', text: turn.prompt, text_elements: [] }],
    model: 'next',
    effort: 'high',
  });
  assert.deepEqual(writes.find((message) => message.id === 'approval').result, { decision: 'decline' });
  assert.deepEqual(await Array.fromAsync(f.actions.startTurn(turn, f.context)), [
    ...nativeGreeting,
    { type: 'done', outcome: 'completed' },
  ]);
  assert.deepEqual(await f.actions.release(member), { ok: true });
  assert.equal(f.processes[0].lifecycle.ended, true);
  assert.equal(f.processes[0].lifecycle.terminated, false);
  assert.deepEqual(await f.actions.openSession({ ...member, resume: { nativeSessionId: nativeThread } }, f.context), {
    ok: true, binding: { state: 'bound', nativeSessionId: nativeThread },
  });
  const resumed = f.processes[1].writes;
  assert.deepEqual(resumed.map((message) => message.method), ['initialize', 'initialized', 'config/read', 'thread/resume']);
  assert.equal(resumed[3].params.threadId, nativeThread);
  assert.equal(resumed[3].params.excludeTurns, true);
  assert.equal(resumed[3].params.sandbox, 'read-only');
  assert.equal(resumed[3].params.approvalPolicy, 'never');
  const continued = await Array.fromAsync(f.actions.startTurn(turn, f.context));
  assert.deepEqual(continued[0], { type: 'native_bound', nativeSessionId: nativeThread });
  assert.equal(continued.at(-1).outcome, 'completed');
  assert.equal(resumed.find((message) => message.method === 'turn/start').params.threadId, nativeThread);
});

test('looks up the exact original thread and rejects a different ID before sending data', async (t) => {
  const f = fixture({ resumeThread: 'different-thread' });
  t.after(() => f.stop());
  const result = await f.actions.openSession({ ...member, resume: { nativeSessionId: nativeThread } }, f.context);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'resume_unavailable');
  const process = f.processes[0];
  assert.deepEqual(process.writes.map((message) => message.method), ['initialize', 'initialized', 'config/read', 'thread/resume']);
  assert.equal(process.lifecycle.ended, true);
  assert.equal((await f.actions.openSession(member, { signal })).ok, false);
});

test('identifies refused launch, failed handshake and duplicate host session without leaking native errors', async (t) => {
  const f = fixture({ onInitialize({ message, send }) {
    send({ id: message.id, error: { code: -32603, message: 'private startup details' } });
  } });
  t.after(() => f.stop());
  const input = { ...member, processPlanId: 'registered-plan' };
  const missing = await f.actions.openSession(input, { signal });
  assert.equal(missing.reason, 'Codex App Server launch port is unavailable');
  const denied = await f.actions.openSession(input, { signal, nativeRuntime: { async openProcess() {
    throw new Error('private grant details');
  } } });
  assert.equal(denied.reason, 'Codex App Server launch plan could not start');
  const handshake = await f.actions.openSession(input, f.context);
  assert.equal(handshake.reason, 'Codex App Server initialize handshake failed');
  assert.equal(f.processes[0].lifecycle.ended, true);

  const retry = fixture();
  t.after(() => retry.stop());
  assert.equal((await retry.actions.openSession(input, retry.context)).ok, true);
  assert.deepEqual(await retry.actions.openSession(input, retry.context), {
    ok: false, code: 'session_busy', reason: 'Codex App Server session ID is already open',
  });
  assert.equal(retry.processes.length, 1);
  const events = await Array.fromAsync(retry.actions.startTurn(turn, retry.context));
  assert.ok(events.some(({ type, text }) => type === 'output' && text.trim()));
  assert.equal(events.at(-1)?.outcome, 'completed');
});

test('ambient MCP blocks both new and resumed native threads before either request', async (t) => {
  const f = fixture({ configResponse: { config: { mcp_servers: { ambient: { command: 'fixture' } } }, origins: {} } });
  t.after(() => f.stop());
  for (const input of [member, { ...member, resume: { nativeSessionId: nativeThread } }]) {
    assert.deepEqual(await f.actions.openSession(input, f.context), {
      ok: false,
      code: 'failed',
      reason: 'Codex App Server MCP configuration is not empty',
    });
    const process = f.processes.at(-1);
    assert.deepEqual(process.writes.map(({ method }) => method), ['initialize', 'initialized', 'config/read']);
    assert.deepEqual(process.writes[2].params, { cwd: member.cwd, includeLayers: false });
    assert.equal(process.lifecycle.ended, true);
  }
});

test('unverified MCP configuration fails closed without claiming a saved thread is unavailable', async (t) => {
  for (const configResponse of [null, {}, { config: {} }, { config: { mcp_servers: null } }, { config: { mcp_servers: [] } }]) {
    const f = fixture({ configResponse });
    t.after(() => f.stop());
    assert.deepEqual(await f.actions.openSession({ ...member, resume: { nativeSessionId: nativeThread } }, f.context), {
      ok: false,
      code: 'failed',
      reason: 'Codex App Server could not verify an empty MCP configuration',
    });
    const [process] = f.processes;
    assert.deepEqual(process.writes.map(({ method }) => method), ['initialize', 'initialized', 'config/read']);
    assert.equal(process.lifecycle.ended, true);
  }
});

test('Stop sends one native interrupt to the exact turn and waits for its terminal event', async (t) => {
  const f = fixture({ interrupted: true });
  t.after(() => f.stop());
  await f.actions.openSession(member, f.context);
  const stream = f.actions.startTurn(turn, f.context);
  let finished = false;
  const reply = Array.fromAsync(stream).finally(() => { finished = true; });
  await f.turnRequested.promise;
  assert.deepEqual(await f.actions.cancel({ ...turn, invocationId: 'stale-turn' }), { ok: false, code: 'turn_ended' });
  assert.deepEqual(await f.actions.cancel(turn), { ok: true });
  await f.interruptRequested.promise;
  assert.equal(finished, false);
  assert.deepEqual(await f.actions.cancel(turn), { ok: true });
  const process = f.processes[0];
  const interrupts = process.writes.filter((message) => message.method === 'turn/interrupt');
  assert.equal(interrupts.length, 1);
  assert.deepEqual(interrupts[0].params, { threadId: nativeThread, turnId: nativeTurn });
  process.terminal('foreign', nativeTurn, 'interrupted');
  process.terminal(nativeThread, nativeTurn, 'interrupted');
  assert.deepEqual(await reply, [{ type: 'done', outcome: 'cancelled' }]);
  assert.equal(process.lifecycle.terminated, false);
  assert.deepEqual(await f.actions.cancel(turn), { ok: false, code: 'turn_ended' });
});

test('a transport close after a text frame does not report a completed turn', async (t) => {
  const f = fixture({ disconnect: true });
  t.after(() => f.stop());
  await f.actions.openSession(member, f.context);
  assert.deepEqual(await Array.fromAsync(f.actions.startTurn(turn, f.context)), [
    { type: 'native_bound', nativeSessionId: nativeThread },
    ...nativeGreeting,
    { type: 'done', outcome: 'failed', errorCode: 'codex_app_server_unavailable' },
  ]);
});

test('a rejected or malformed turn acknowledgement publishes neither native binding nor queued output', async (t) => {
  for (const acknowledgement of [null, { turn: { id: 'invalid turn' } }, { turn: { id: nativeTurn, status: 'failed' } }]) {
    const f = fixture({ acknowledgement });
    t.after(() => f.stop());
    assert.equal((await f.actions.openSession(member, f.context)).ok, true);
    assert.deepEqual(await Array.fromAsync(f.actions.startTurn(turn, f.context)), [
      { type: 'done', outcome: 'failed', errorCode: 'codex_app_server_unavailable' },
    ]);
  }
});

test('supplements the exact active turn and observes a distinct read receipt', async (t) => {
  const f = fixture({ holdTurn: true });
  t.after(() => f.stop());
  await f.actions.openSession(member, f.context);
  const stream = f.actions.startTurn(turn, f.context);
  assert.equal((await stream.next()).value.type, 'native_bound');
  assert.deepEqual(f.actions.describe().input, { steer: true, readReceipt: true, inspect: true });

  const input = { ...turn, deliveryId: 'delivery-1', text: 'Extra context', messageIds: ['message-1'] };
  assert.equal(await f.actions.inspectInput(input), 'not_accepted');
  assert.deepEqual(await f.actions.input({ ...input, invocationId: 'stale' }), { status: 'turn_ended' });
  assert.deepEqual(await f.actions.input({ ...input, text: '  ' }), { status: 'rejected', reason: 'invalid_input' });
  assert.deepEqual(await f.actions.input({ ...input, force: true, images: ['G:/isolated-project/figure.png'] }), {
    status: 'rejected', reason: 'invalid_input',
  });
  assert.deepEqual(await f.actions.input({ ...input, force: true }), { status: 'accepted' });
  assert.equal(await f.actions.inspectInput(input), 'accepted');
  assert.equal(await f.actions.inspectInput({ ...input, invocationId: 'stale' }), 'unknown');
  const process = f.processes[0];
  const writes = process.writes.filter(({ method }) => method === 'turn/steer');
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].params, {
    threadId: nativeThread,
    expectedTurnId: nativeTurn,
    clientUserMessageId: input.deliveryId,
    input: [{ type: 'text', text: input.text }],
  });

  const observed = (threadId, turnId, clientId, method = 'item/completed') =>
    process.send({ method, params: { threadId, turnId, item: { type: 'userMessage', clientId } } });
  observed('other-thread', nativeTurn, input.deliveryId);
  observed(nativeThread, 'old-turn', input.deliveryId);
  observed(nativeThread, nativeTurn, 'untracked');
  observed(nativeThread, nativeTurn, input.deliveryId, 'item/started');
  process.send({ method: 'item/agentMessage/delta', params: {
    threadId: nativeThread, turnId: nativeTurn, itemId: 'barrier', delta: 'before receipt',
  } });
  assert.deepEqual((await stream.next()).value, {
    type: 'output', text: 'before receipt',
    message: { nativeId: 'barrier', nativeTurnId: nativeTurn, channel: 'unknown', complete: false, textMode: 'append' },
  });

  observed(nativeThread, nativeTurn, input.deliveryId);
  observed(nativeThread, nativeTurn, input.deliveryId);
  process.terminal(nativeThread, nativeTurn, 'completed');
  assert.deepEqual((await stream.next()).value, { type: 'input_read', deliveryId: input.deliveryId });
  assert.deepEqual((await stream.next()).value, { type: 'done', outcome: 'completed' });
  assert.deepEqual(await f.actions.input(input), { status: 'turn_ended' });
  await stream.return();
});

test('a crossed steer request without exact acknowledgement stays unknown and still observes consumption', async (t) => {
  for (const steerAcknowledgement of [null, { turnId: 'different-turn' }]) {
    const f = fixture({ holdTurn: true, steerAcknowledgement });
    t.after(() => f.stop());
    await f.actions.openSession(member, f.context);
    const stream = f.actions.startTurn(turn, f.context);
    assert.equal((await stream.next()).value.type, 'native_bound');
    const input = { ...turn, deliveryId: 'delivery-unknown', text: 'Supplement', messageIds: ['message-2'] };
    assert.deepEqual(await f.actions.input(input), { status: 'unknown' });
    assert.equal(await f.actions.inspectInput(input), 'unknown');
    const process = f.processes[0];
    assert.equal(process.writes.filter(({ method }) => method === 'turn/steer').length, 1);
    process.send({ method: 'item/completed', params: {
      threadId: nativeThread, turnId: nativeTurn, item: { type: 'userMessage', clientId: input.deliveryId },
    } });
    process.terminal(nativeThread, nativeTurn, 'completed');
    assert.deepEqual(await Array.fromAsync(stream), [
      { type: 'input_read', deliveryId: input.deliveryId },
      { type: 'done', outcome: 'completed' },
    ]);
  }
});

test('a queued terminal frame fences input before the stream consumer advances', async (t) => {
  for (const holdTurn of [true, false]) {
    const f = fixture({ holdTurn });
    t.after(() => f.stop());
    await f.actions.openSession(member, f.context);
    const stream = f.actions.startTurn(turn, f.context);
    assert.equal((await stream.next()).value.type, 'native_bound');
    const native = f.processes[0];
    if (holdTurn) native.terminal(nativeThread, nativeTurn, 'completed');
    await new Promise(setImmediate);
    const result = await f.actions.input({ ...turn, deliveryId: 'too-late', text: 'Late', messageIds: [] });
    assert.deepEqual(result, { status: 'turn_ended' });
    assert.equal(native.writes.filter(({ method }) => method === 'turn/steer').length, 0);
    assert.deepEqual((await Array.fromAsync(stream)).at(-1), { type: 'done', outcome: 'completed' });
  }
});

test('Stop preserves a native read receipt queued before interruption', async (t) => {
  const f = fixture({ holdTurn: true });
  t.after(() => f.stop());
  await f.actions.openSession(member, f.context);
  const stream = f.actions.startTurn(turn, f.context);
  assert.equal((await stream.next()).value.type, 'native_bound');
  const deliveryId = 'read-before-stop';
  const result = await f.actions.input({ ...turn, deliveryId, text: 'Read me', messageIds: [] });
  assert.deepEqual(result, { status: 'accepted' });
  const native = f.processes[0];
  native.send({ method: 'item/completed', params: {
    threadId: nativeThread, turnId: nativeTurn, item: { type: 'userMessage', clientId: deliveryId },
  } });
  assert.deepEqual(await f.actions.cancel(turn), { ok: true });
  native.terminal(nativeThread, nativeTurn, 'interrupted');
  assert.deepEqual(await Array.fromAsync(stream), [
    { type: 'input_read', deliveryId },
    { type: 'done', outcome: 'cancelled' },
  ]);
});

test('one delivery ID writes at most one native input within the active turn', async (t) => {
  const f = fixture({ holdTurn: true });
  t.after(() => f.stop());
  await f.actions.openSession(member, f.context);
  const stream = f.actions.startTurn(turn, f.context);
  assert.equal((await stream.next()).value.type, 'native_bound');
  const input = { ...turn, deliveryId: 'same-delivery', text: 'Original', messageIds: ['original'] };
  assert.deepEqual(await Promise.all([
    f.actions.input(input),
    f.actions.input({ ...input, force: true }),
    f.actions.input({ ...input, text: 'Different' }),
  ]), [
    { status: 'accepted' },
    { status: 'accepted' },
    { status: 'rejected', reason: 'invalid_input' },
  ]);
  const native = f.processes[0];
  native.send({ method: 'item/completed', params: {
    threadId: nativeThread, turnId: nativeTurn, item: { type: 'userMessage', clientId: input.deliveryId },
  } });
  assert.deepEqual((await stream.next()).value, { type: 'input_read', deliveryId: input.deliveryId });
  assert.deepEqual(await f.actions.input(input), { status: 'accepted' });
  assert.equal(native.writes.filter(({ method }) => method === 'turn/steer').length, 1);
  native.terminal(nativeThread, nativeTurn, 'completed');
  assert.deepEqual(await Array.fromAsync(stream), [{ type: 'done', outcome: 'completed' }]);
});

test('the declared version probe accepts supported stable Codex banners and retires each process', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'codex-detect-'));
  const previous = process.env;
  process.env = { ...previous, CODEX_HOME: home, ProgramData: home, CODEX_API_KEY: '', OPENAI_API_KEY: '',
    OPENAI_BASE_URL: '', OPENAI_API_BASE: '' };
  t.after(async () => {
    process.env = previous;
    await rm(home, { recursive: true, force: true });
  });
  const f = fixture();
  t.after(() => f.stop());
  const unavailable = { status: 'unavailable', reason: 'codex_v2_native_version_unavailable' };
  assert.deepEqual(await f.actions.detect({}, f.context), unavailable);
  const probe = { requestId: 'discovery-1', planId: 'codex-app-server-detect' };
  const banners = [
    ['codex-cli 0.173.0\r\n', '0.173.0'],
    ['codex-cli 0.174.1\n', '0.174.1'],
    ['codex-cli 1.0.0\n', '1.0.0'],
    ['codex-cli 0.172.99'],
    ['codex-cli 0.173.0-alpha.1'],
    ['v24.20.0'],
    ['launcher 9.8.7'],
    ['codex-cli 2.3.4 x'],
  ];
  for (const [banner, version] of banners) {
    let closed = false;
    const result = await f.actions.detect(probe, {
      signal,
      nativeRuntime: {
        async openProcess(request) {
          assert.deepEqual(request, { hostSessionId: probe.requestId, planId: probe.planId });
          return {
            stdout: [Buffer.from(banner.slice(0, 6)), Buffer.from(banner.slice(6))],
            stderr: [],
            exit: [{ code: 0 }],
            async endInput() {},
            async terminate() { closed = true; },
          };
        },
      },
    });
    assert.deepEqual(result, version
      ? { status: 'login-required', version, defaultCarrier: 'app_server', supportedCarriers: ['app_server', 'cli'],
          supportsNativeTool: { app_server: true, cli: true }, defaultServiceTier: 'standard', defaultServiceTierLabel: '标准',
          configurationMode: 'native', requiresSetup: true,
          setupTarget: 'inline', setupHint: '请在本机完成 Codex 登录（codex login），或在 ~/.codex/config.toml 配置可用的 provider 与模型。' }
      : unavailable, banner);
    assert.ok(closed);
  }
  assert.equal(f.starts.length, 0);
});


const upstreamId = 'de13cfee-b18f-4827-87ea-33f510a86bc2';
const accepted = { turn: { id: nativeTurn, status: 'inProgress', items: [] } };
const retry = (details, threadId = nativeThread, turnId = nativeTurn) => ({
  method: 'error',
  params: { threadId, turnId, error: { message: 'Reconnecting... 1/5', additionalDetails: details } },
});
const terminal = (status, error) => ({
  method: 'turn/completed',
  params: { threadId: nativeThread, turn: { id: nativeTurn, status, error } },
});
const processing = 'An error occurred while processing your request. request ID ' + upstreamId;
const highDemand = 'Currently experiencing high demand, which may cause temporary errors.';

test('the accepted turn reports only fixed upstream evidence, with terminal and recovery precedence', async (t) => {
  for (const [error, reason, requestId] of [
    [{ message: 'stream disconnected before completion' }, 'upstream_service_error', upstreamId],
    [{ message: 'connect ETIMEDOUT' }, 'network_error', undefined],
    [{ message: 'unexpected opaque diagnostic', additionalDetails: 'token=never-surface-this' }, undefined, undefined],
  ]) {
    const f = fixture({ onTurnStart({ reply, send }) {
      send(retry(highDemand));
      reply(accepted);
      send(retry(processing + ' Authorization: Bearer never-surface-this'));
      send(retry(highDemand, 'foreign-thread'));
      send(retry(highDemand, nativeThread, 'stale-turn'));
      send(terminal('failed', error));
      send(retry(highDemand));
    } });
    t.after(() => f.stop());
    assert.equal((await f.actions.openSession(member, f.context)).ok, true);
    const events = await Array.fromAsync(f.actions.startTurn(turn, f.context));
    assert.deepEqual(events.at(-1).nativeTurnEvidence, {
      nativeSessionId: nativeThread,
      failure: { ...(reason && { reasonCode: reason }), ...(requestId && { upstreamRequestId: requestId }) },
    });
    assert.doesNotMatch(JSON.stringify(events.at(-1)), /never-surface-this|foreign-thread|stale-turn/);
  }
});

test('genuine EOF reports only accepted evidence and successful progress clears an earlier cause', async (t) => {
  for (const scenario of ['accepted', 'recovered', 'sparse', 'disposed']) {
    const f = fixture({ onTurnStart({ reply, send }) {
      send(retry(highDemand));
      reply(scenario === 'sparse' ? { turn: { id: nativeTurn, status: 'inProgress' } } : accepted);
      send(retry(processing));
      if (scenario === 'recovered') send({
        method: 'item/completed',
        params: { threadId: nativeThread, turnId: nativeTurn, item: { id: 'item', status: 'completed' } },
      });
    } });
    t.after(() => f.stop());
    await f.actions.openSession(member, f.context);
    const stream = f.actions.startTurn(turn, f.context);
    await stream.next();
    if (scenario === 'disposed') await f.actions.release(member);
    else f.processes[0].disconnect();
    const events = await Array.fromAsync(stream);
    const expected = scenario === 'accepted' ? { reasonCode: 'upstream_service_error', upstreamRequestId: upstreamId }
      : scenario === 'recovered' ? { reasonCode: 'stream_disconnected' } : undefined;
    assert.deepEqual(events.at(-1).nativeTurnEvidence?.failure, expected, scenario);
  }
});

test('served model evidence stays in the exact accepted root turn and never carries extra trace fields', async (t) => {
  let first = true;
  const observation = {
    provider: 'codex', carrier: 'app_server', eventType: 'response.completed',
    servedModel: 'gpt-5.3-codex', servedResponseId: 'resp_exact', servedModelSource: 'sse_response_object',
  };
  const f = fixture({ onTurnStart({ reply, send, sendModel }) {
    sendModel({ ...observation, nativeSessionId: nativeThread, servedModel: 'stale' });
    reply(accepted);
    sendModel({ ...observation, nativeSessionId: 'foreign-thread', servedModel: 'unowned' });
    if (first) sendModel({ ...observation, nativeSessionId: nativeThread, token: 'never-surface-this' });
    first = false;
    send(terminal('completed'));
  } });
  t.after(() => f.stop());
  await f.actions.openSession(member, f.context);
  const events = await Array.fromAsync(f.actions.startTurn(turn, f.context));
  const evidence = events.at(-1).nativeTurnEvidence;
  assert.equal(evidence?.nativeSessionId, nativeThread);
  assert.deepEqual(JSON.parse(JSON.stringify(evidence.servedModel)), observation);
  const next = await Array.fromAsync(f.actions.startTurn({ ...turn, invocationId: 'next' }, f.context));
  assert.equal(next.at(-1).nativeTurnEvidence, undefined);
});
