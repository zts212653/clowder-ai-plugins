import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import plugin from '../src/index.mjs';

const signal = new AbortController().signal;
const member = { sessionId: 'host-session', cwd: 'G:/isolated-project', instructions: 'Answer briefly.' };
const turn = { sessionId: member.sessionId, invocationId: 'host-turn', prompt: 'Say hello.' };
const nativeThread = 'native-thread';
const nativeTurn = 'native-turn';

function fixture({
  resumeThread = nativeThread,
  interrupted = false,
  holdTurn = false,
  steerAcknowledgement = { turnId: nativeTurn },
  disconnect = false,
  configResponse = { config: { mcp_servers: {} }, origins: {} },
  acknowledgement = { turn: { id: nativeTurn, status: 'inProgress' } },
} = {}) {
  const processes = [];
  const starts = [];
  const turnRequested = Promise.withResolvers();
  const interruptRequested = Promise.withResolvers();
  const context = {
    signal,
    nativeRuntime: {
      async openProcess(plan, openedSignal) {
        starts.push({ plan, openedSignal });
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        const exited = Promise.withResolvers();
        const writes = [];
        const lifecycle = { ended: false, terminated: false };
        const send = (envelope) => {
          const bytes = Buffer.from(JSON.stringify(envelope) + '\n');
          const split = bytes.indexOf(Buffer.from('猫')) + 1;
          if (split > 0) stdout.write(bytes.subarray(0, split));
          stdout.write(bytes.subarray(split));
        };
        const terminal = (threadId, turnId, status) =>
          send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status } } });
        const finish = () => {
          stdout.end();
          stderr.end();
          exited.resolve({ code: 0, signal: null });
        };
        const process = {
          stdout,
          stderr,
          async write(bytes) {
            const message = JSON.parse(Buffer.from(bytes).toString('utf8'));
            writes.push(message);
            const reply = (result) => send({ id: message.id, result });
            if (message.method === 'initialize') reply({});
            if (message.method === 'config/read') {
              if (configResponse === null) send({ id: message.id, error: { code: -32601, message: 'Config unavailable' } });
              else reply(configResponse);
            }
            if (message.method === 'thread/start') reply({ thread: { id: nativeThread } });
            if (message.method === 'thread/resume') reply({ thread: { id: resumeThread } });
            if (message.method === 'turn/start') {
              turnRequested.resolve();
              if (!interrupted && !holdTurn) {
                send({ id: 'approval', method: 'item/commandExecution/requestApproval', params: { threadId: nativeThread, turnId: nativeTurn } });
                send({ method: 'item/agentMessage/delta', params: { threadId: 'foreign', turnId: nativeTurn, delta: 'wrong' } });
                terminal('foreign', nativeTurn, 'failed');
                terminal(nativeThread, 'old-turn', 'failed');
                send({ method: 'item/agentMessage/delta', params: { threadId: nativeThread, turnId: nativeTurn, itemId: 'one', delta: '你好，猫' } });
                send({ method: 'item/completed', params: { threadId: nativeThread, turnId: nativeTurn, item: { id: 'one', type: 'agentMessage', text: '你好，猫' } } });
                if (!disconnect) terminal(nativeThread, nativeTurn, 'completed');
              }
              if (acknowledgement) reply(acknowledgement);
              else send({ id: message.id, error: { code: -32603, message: 'Turn rejected' } });
              if (disconnect) finish();
            }
            if (message.method === 'turn/steer') {
              if (steerAcknowledgement) reply(steerAcknowledgement);
              else send({ id: message.id, error: { code: -32603, message: 'Steer rejected' } });
            }
            if (message.method === 'turn/interrupt') {
              reply({});
              interruptRequested.resolve();
            }
          },
          async endInput() {
            lifecycle.ended = true;
            finish();
          },
          exit: (async function* () { yield await exited.promise; })(),
          async terminate() {
            lifecycle.terminated = true;
            finish();
          },
        };
        processes.push({ writes, lifecycle, terminal, send });
        return process;
      },
    },
  };
  const running = plugin.create().start();
  return { ...running, context, processes, starts, turnRequested, interruptRequested };
}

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
    { type: 'output', text: '你好，猫' },
    { type: 'done', outcome: 'completed' },
  ]);
  assert.deepEqual(writes[4].params, {
    threadId: nativeThread,
    input: [{ type: 'text', text: turn.prompt, text_elements: [] }],
    model: 'next',
    effort: 'high',
  });
  assert.equal(writes.find((message) => message.id === 'approval').error.code, -32601);
  assert.deepEqual(await Array.fromAsync(f.actions.startTurn(turn, f.context)), [
    { type: 'output', text: '你好，猫' },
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
    { type: 'output', text: '你好，猫' },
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
  assert.deepEqual(f.actions.describe().input, { steer: true, readReceipt: true });

  const input = { ...turn, deliveryId: 'delivery-1', text: 'Extra context', messageIds: ['message-1'] };
  assert.deepEqual(await f.actions.input({ ...input, invocationId: 'stale' }), { status: 'turn_ended' });
  assert.deepEqual(await f.actions.input({ ...input, text: '  ' }), { status: 'rejected', reason: 'invalid_input' });
  assert.deepEqual(await f.actions.input({ ...input, force: true, images: ['G:/isolated-project/figure.png'] }), {
    status: 'accepted',
  });
  const process = f.processes[0];
  const writes = process.writes.filter(({ method }) => method === 'turn/steer');
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].params, {
    threadId: nativeThread,
    expectedTurnId: nativeTurn,
    clientUserMessageId: input.deliveryId,
    input: [
      { type: 'text', text: input.text },
      { type: 'localImage', path: 'G:/isolated-project/figure.png' },
    ],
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
  assert.deepEqual((await stream.next()).value, { type: 'output', text: 'before receipt' });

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

test('detection uses the read-only Host inspection port', async (t) => {
  const f = fixture();
  t.after(() => f.stop());
  assert.deepEqual(await f.actions.detect({}, f.context), { status: 'unavailable' });
  assert.deepEqual(await f.actions.detect({}, {
    signal,
    nativeRuntime: {
      async inspect(actualSignal) {
        assert.equal(actualSignal, signal);
        return { status: 'ready', version: '0.173.0' };
      },
    },
  }), { status: 'ready', version: '0.173.0' });
  assert.equal(f.starts.length, 0);
});
