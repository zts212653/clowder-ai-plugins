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
  disconnect = false,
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
            if (message.method === 'thread/start') reply({ thread: { id: nativeThread } });
            if (message.method === 'thread/resume') reply({ thread: { id: resumeThread } });
            if (message.method === 'turn/start') {
              turnRequested.resolve();
              if (!interrupted) {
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
        processes.push({ writes, lifecycle, terminal });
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
  assert.deepEqual(writes.slice(0, 3).map((message) => message.method), ['initialize', 'initialized', 'thread/start']);
  assert.equal(writes[2].params.developerInstructions, member.instructions);
  assert.equal(writes[2].params.sandbox, 'read-only');
  assert.equal(writes[2].params.approvalPolicy, 'never');
  assert.deepEqual(await Array.fromAsync(f.actions.startTurn({ ...turn, model: 'next', effort: 'high' }, f.context)), [
    { type: 'native_bound', nativeSessionId: nativeThread },
    { type: 'output', text: '你好，猫' },
    { type: 'done', outcome: 'completed' },
  ]);
  assert.deepEqual(writes[3].params, {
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
  assert.deepEqual(resumed.map((message) => message.method), ['initialize', 'initialized', 'thread/resume']);
  assert.equal(resumed[2].params.threadId, nativeThread);
  assert.equal(resumed[2].params.excludeTurns, true);
  assert.equal(resumed[2].params.sandbox, 'read-only');
  assert.equal(resumed[2].params.approvalPolicy, 'never');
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
  assert.deepEqual(process.writes.map((message) => message.method), ['initialize', 'initialized', 'thread/resume']);
  assert.equal(process.lifecycle.ended, true);
  assert.equal((await f.actions.openSession(member, { signal })).ok, false);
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
