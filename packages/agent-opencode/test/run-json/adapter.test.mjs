import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PassThrough, Readable } from 'node:stream';
import { test } from 'node:test';
import plugin from '../../src/run-json/index.mjs';

const member = { sessionId: 'host-session', cwd: 'G:/isolated-project', instructions: 'Answer briefly.', model: 'qa/fixture' };
const turn = { sessionId: member.sessionId, invocationId: 'host-turn', prompt: '--literal hello' };
const nativeId = 'ses_nativeG3';
const stream = (events) => {
  const bytes = Buffer.from(events.map((frame) => JSON.stringify(frame)).join('\r\n') + '\r\n');
  const split = bytes.indexOf(Buffer.from('猫')) + 1;
  return Readable.from([bytes.subarray(0, split), bytes.subarray(split)]);
};

function fixture(events, { exitCode = 0 } = {}) {
  const started = [];
  let terminated = 0;
  const context = {
    signal: new AbortController().signal,
    nativeRuntime: {
      async openProcess(input) {
        started.push(input);
        return {
          stdout: stream(events),
          stderr: Readable.from([Buffer.from('private diagnostic')]),
          async endInput() {},
          exit: (async function* () { yield { code: exitCode, signal: null }; })(),
          async terminate() { terminated++; },
        };
      },
    },
  };
  const { actions, stop } = plugin.create().start();
  return { actions, stop, context, started, get terminated() { return terminated; } };
}

test('runs once through the Host port and binds before emitting decoded output and cached usage', async (t) => {
  const f = fixture([
    { type: 'step_start', sessionID: nativeId },
    { type: 'reasoning', sessionID: nativeId, part: { text: 'context note' } },
    { type: 'text', sessionID: nativeId, part: { type: 'text', text: '你好，猫' } },
    { type: 'step_finish', sessionID: nativeId, part: { tokens: { input: 3, output: 2, cache: { read: 5 } } } },
  ]);
  t.after(f.stop);
  assert.deepEqual(await f.actions.openSession(member, f.context), { ok: true, binding: { state: 'pending_first_input' } });
  assert.deepEqual(f.started, []);
  assert.deepEqual(await Array.fromAsync(f.actions.startTurn(turn, f.context)), [
    { type: 'native_bound', nativeSessionId: nativeId },
    { type: 'thinking', text: 'context note' },
    { type: 'output', text: '你好，猫' },
    { type: 'done', outcome: 'completed', messageUsage: { inputTokens: 8, lastTurnInputTokens: 8, outputTokens: 2, cacheReadTokens: 5 } },
  ]);
  assert.deepEqual(f.started, [{ hostSessionId: member.sessionId, planId: 'turn' }]);
  assert.equal(f.terminated, 0);
});

test('resumes the requested native ID without opening a different session', async (t) => {
  const f = fixture([{ type: 'step_start', sessionID: nativeId }, { type: 'text', sessionID: nativeId, part: { text: 'continued' } }]);
  t.after(f.stop);
  const resume = { ...member, resume: { nativeSessionId: nativeId, onUnavailable: 'fail' } };
  assert.deepEqual(await f.actions.openSession(resume, f.context), { ok: true, binding: { state: 'bound', nativeSessionId: nativeId } });
  assert.deepEqual(await Array.fromAsync(f.actions.startTurn(turn, f.context)), [
    { type: 'output', text: 'continued' }, { type: 'done', outcome: 'completed' },
  ]);
  assert.deepEqual(f.started, [{ hostSessionId: member.sessionId, planId: 'turn' }]);
});

test('rejects a native ID mismatch before any output, without retrying', async (t) => {
  const f = fixture([{ type: 'step_start', sessionID: 'ses_unexpected' }, { type: 'text', part: { text: 'foreign output' } }]);
  t.after(f.stop);
  await f.actions.openSession({ ...member, resume: { nativeSessionId: nativeId, onUnavailable: 'fail' } });
  const events = await Array.fromAsync(f.actions.startTurn(turn, f.context));
  assert.deepEqual(events.map(({ type }) => type), ['error', 'done']);
  assert.equal(events[0].code, 'resume_unavailable');
  assert.equal(events[1].outcome, 'failed');
  assert.equal(f.started.length, 1);
});

test('exposes a terminal failure without forwarding raw provider diagnostics', async (t) => {
  const f = fixture([{ type: 'error', error: { message: `private ${randomUUID()}` } }], { exitCode: 1 });
  t.after(f.stop);
  await f.actions.openSession(member);
  const events = await Array.fromAsync(f.actions.startTurn(turn, f.context));
  assert.deepEqual(events, [
    { type: 'error', code: 'opencode_native_failed', message: 'OpenCode native turn failed', disposition: 'terminal' },
    { type: 'done', outcome: 'failed', errorCode: 'opencode_native_failed' },
  ]);
});

test('matching cancellation terminates once and waits for the Host cleanup', async (t) => {
  const f = fixture([]);
  t.after(f.stop);
  const stdout = new PassThrough();
  const exited = Promise.withResolvers();
  const cleanup = Promise.withResolvers();
  let terminations = 0;
  f.context.nativeRuntime.openProcess = async () => ({
    stdout,
    stderr: Readable.from([]),
    async endInput() {},
    exit: (async function* () { yield await exited.promise; })(),
    async terminate() {
      terminations++;
      stdout.end();
      exited.resolve({ code: null, signal: 'SIGTERM' });
      await cleanup.promise;
    },
  });
  await f.actions.openSession(member, f.context);
  const events = f.actions.startTurn(turn, f.context);
  stdout.write(JSON.stringify({ type: 'step_start', sessionID: nativeId }) + '\n');
  assert.equal((await events.next()).value.type, 'native_bound');
  assert.deepEqual(await f.actions.cancel({ ...turn, invocationId: 'other-turn' }), { ok: false, code: 'turn_ended' });
  const stopping = f.actions.cancel(turn);
  let ended = false;
  const terminal = events.next().then((result) => { ended = true; return result; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ended, false);
  cleanup.resolve();
  assert.deepEqual((await terminal).value, { type: 'done', outcome: 'cancelled' });
  assert.deepEqual(await stopping, { ok: true });
  assert.deepEqual(await f.actions.release(member), { ok: true });
  assert.equal(terminations, 1);
});

test('reports an occupied native session from the Host process grant without forwarding its details', async (t) => {
  const f = fixture([{ type: 'step_start', sessionID: nativeId }, { type: 'text', sessionID: nativeId, part: { text: 'continued' } }]);
  t.after(f.stop);
  const originalOpen = f.context.nativeRuntime.openProcess;
  f.context.nativeRuntime.openProcess = async () => {
    throw Object.assign(new Error('private local diagnostic'), { code: 'session_busy' });
  };
  await f.actions.openSession({ ...member, resume: { nativeSessionId: nativeId, onUnavailable: 'fail' } });
  const occupied = await Array.fromAsync(f.actions.startTurn(turn, f.context));
  assert.deepEqual(occupied.map((event) => [event.type, event.code ?? event.errorCode]), [
    ['error', 'session_busy'],
    ['done', 'session_busy'],
  ]);
  assert.doesNotMatch(occupied[0].message, /private local diagnostic/);
  assert.equal(f.started.length, 0);
  f.context.nativeRuntime.openProcess = originalOpen;
  const resumed = await Array.fromAsync(f.actions.startTurn({ ...turn, invocationId: 'retry-turn' }, f.context));
  assert.deepEqual(resumed, [
    { type: 'output', text: 'continued' },
    { type: 'done', outcome: 'completed' },
  ]);
  assert.deepEqual(f.started, [{ hostSessionId: member.sessionId, planId: 'turn' }]);
});

const toolFrame = (tool = 'read') => ({
  type: 'tool_use',
  sessionID: nativeId,
  part: { callID: 'fixture-call', tool, state: { input: { file: 'fixture.txt' } } },
});
const textFrame = (text) => ({ type: 'text', sessionID: nativeId, part: { text } });

test('read-only authorization selects the restricted agent without auto approval', async (t) => {
  const f = fixture([textFrame('looked')]);
  t.after(f.stop);
  f.context.nativeRuntime.prepare = async (input) => {
    assert.equal(input.hostSessionId, member.sessionId);
    return { readOnly: true };
  };
  await f.actions.openSession(member, f.context);
  const events = await Array.fromAsync(f.actions.startTurn(turn, f.context));
  assert.equal(events.at(-1).outcome, 'completed');
  assert.deepEqual(f.started, [{ hostSessionId: member.sessionId, planId: 'read-only-turn' }]);
});

test('a trailing tool result recovers once in the same native session without tools', async (t) => {
  const f = fixture([textFrame('prelude'), toolFrame()]);
  t.after(f.stop);
  f.context.nativeRuntime.prepare = async () => ({ readOnly: false });
  const open = f.context.nativeRuntime.openProcess;
  f.context.nativeRuntime.openProcess = async (input) => {
    const next = await open(input);
    return f.started.length === 1 ? next : { ...next, stdout: stream([textFrame('final answer')]) };
  };
  await f.actions.openSession(member, f.context);
  const events = await Array.fromAsync(f.actions.startTurn(turn, f.context));
  assert.deepEqual(events.map((event) => event.type), ['native_bound', 'output', 'tool_call', 'output', 'done']);
  assert.equal(events.at(-2).text, 'final answer');
  assert.equal(events.at(-1).outcome, 'completed');
  assert.deepEqual(f.started, [
    { hostSessionId: member.sessionId, planId: 'turn' },
    { hostSessionId: member.sessionId, planId: 'finalize-turn' },
  ]);
});

test('a recovery that attempts a tool or changes native session never publishes its output', async (t) => {
  for (const unsafe of [
    toolFrame('bash'),
    { type: 'step_start', sessionID: 'ses_wrong' },
  ]) {
    const f = fixture([toolFrame()]);
    t.after(f.stop);
    f.context.nativeRuntime.prepare = async () => ({ readOnly: false });
    const open = f.context.nativeRuntime.openProcess;
    f.context.nativeRuntime.openProcess = async (input) => {
      const next = await open(input);
      return f.started.length === 1 ? next : { ...next, stdout: stream([textFrame('unverified'), unsafe]) };
    };
    await f.actions.openSession(member, f.context);
    const events = await Array.fromAsync(f.actions.startTurn(turn, f.context));
    assert.equal(f.started.length, 2);
    assert.equal(events.filter((event) => event.type === 'tool_call').length, 1);
    const output = events.filter((event) => event.type === 'output').map(({ text }) => text).join('');
    assert.doesNotMatch(output, /unverified/);
    assert.match(output, /did not produce a final/i);
  }
});

test('cancelling after the tool frame does not spawn a finalizer', async (t) => {
  const f = fixture([toolFrame()]);
  t.after(f.stop);
  f.context.nativeRuntime.prepare = async () => ({ readOnly: false });
  await f.actions.openSession(member, f.context);
  const stream = f.actions.startTurn(turn, f.context);
  assert.equal((await stream.next()).value.type, 'native_bound');
  assert.equal((await stream.next()).value.type, 'tool_call');
  assert.deepEqual(await f.actions.cancel(turn), { ok: true });
  assert.deepEqual(await Array.fromAsync(stream), [{ type: 'done', outcome: 'cancelled' }]);
  assert.equal(f.started.length, 1);
});

test('Run JSON pairs native tool results and preserves the final answer', async (t) => {
  const output = 'read marker '.repeat(800);
  const f = fixture([
    { type: 'step_start', sessionID: nativeId },
    textFrame('prelude'),
    {
      type: 'tool_use', sessionID: nativeId,
      part: { id: 'native-read', tool: 'read', state: { status: 'completed', input: { path: 'fixture.txt' }, output } },
    },
    { type: 'step_finish', sessionID: nativeId, part: { tokens: { input: 2, output: 1 } } },
    { type: 'step_start', sessionID: nativeId },
    {
      type: 'tool_use', sessionID: nativeId,
      part: { callID: 'grep-next', tool: 'grep', state: { status: 'error', error: 'No such file' } },
    },
    {
      type: 'tool_use', sessionID: nativeId,
      part: { id: 'empty-read', tool: 'read', state: { status: 'completed', output: '' } },
    },
    textFrame('actual final answer'),
    { type: 'step_finish', sessionID: nativeId, part: { tokens: { input: 38, output: 8 } } },
  ]);
  t.after(f.stop);
  f.context.nativeRuntime.prepare = async () => ({ readOnly: false });
  await f.actions.openSession(member, f.context);
  const events = await Array.fromAsync(f.actions.startTurn(turn, f.context));
  assert.deepEqual(events.filter((event) => event.type === 'native_bound').map((event) => event.nativeSessionId), [nativeId]);
  const toolEvents = events.filter((event) => event.type === 'tool_call' || event.type === 'tool_result');
  assert.deepEqual(toolEvents.map(({ type, callId }) => [type, callId]), [
    ['tool_call', 'native-read'], ['tool_result', 'native-read'],
    ['tool_call', 'grep-next'], ['tool_result', 'grep-next'],
    ['tool_call', 'empty-read'], ['tool_result', 'empty-read'],
  ]);
  assert.deepEqual(toolEvents[1], { type: 'tool_result', callId: 'native-read', status: 'ok', output: output.slice(0, 8192) });
  assert.deepEqual(toolEvents[3], { type: 'tool_result', callId: 'grep-next', status: 'error', output: 'No such file' });
  assert.deepEqual(toolEvents[5], { type: 'tool_result', callId: 'empty-read', status: 'ok' });
  assert.equal(events.at(-2).text, 'actual final answer');
  assert.equal(events.at(-1).messageUsage.inputTokens, 38);
  assert.equal(f.started.length, 1);
});

test('Run JSON recovery keeps private tool results out of the replacement answer', async (t) => {
  const privateOutput = 'file:///test-only/private.pem sk-fixture-private-test';
  const tool = toolFrame();
  tool.part.state.status = 'completed';
  tool.part.state.output = privateOutput;
  for (const expected of ['  ', 'Line one\n\nLine two']) {
    const f = fixture([textFrame('prelude'), tool, textFrame('  ')]);
    t.after(f.stop);
    f.context.nativeRuntime.prepare = async () => ({ readOnly: false });
    const open = f.context.nativeRuntime.openProcess;
    f.context.nativeRuntime.openProcess = async (input) => {
      const next = await open(input);
      return f.started.length === 1 ? next : { ...next, stdout: stream([textFrame(expected)]) };
    };
    await f.actions.openSession(member, f.context);
    const events = await Array.fromAsync(f.actions.startTurn(turn, f.context));
    const final = events.at(-2);
    assert.equal(final.textMode, 'replace');
    if (expected.trim()) assert.equal(final.text, expected);
    else assert.match(final.text, /did not produce a final answer/);
    assert.equal(events.find(({ type }) => type === 'tool_result').output, privateOutput);
    assert.doesNotMatch(final.text, /test-only|sk-fixture-private-test/);
    assert.equal(f.started.length, 2);
  }
});
