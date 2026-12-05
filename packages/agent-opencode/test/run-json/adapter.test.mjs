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
    { type: 'text', sessionID: nativeId, part: { type: 'text', text: '你好，猫' } },
    { type: 'step_finish', sessionID: nativeId, part: { tokens: { input: 3, output: 2, cache: { read: 5 } } } },
  ]);
  t.after(f.stop);
  assert.deepEqual(await f.actions.openSession(member, f.context), { ok: true, binding: { state: 'pending_first_input' } });
  assert.deepEqual(f.started, []);
  assert.deepEqual(await Array.fromAsync(f.actions.startTurn(turn, f.context)), [
    { type: 'native_bound', nativeSessionId: nativeId },
    { type: 'output', text: '你好，猫' },
    { type: 'done', outcome: 'completed', messageUsage: { inputTokens: 8, lastTurnInputTokens: 8, outputTokens: 2, cacheReadTokens: 5 } },
  ]);
  assert.deepEqual(f.started, [{ hostSessionId: member.sessionId,
    args: ['run', '--standalone', '-m', 'qa/fixture', '--format', 'json', '--auto', '--', '--literal hello'] }]);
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
  assert.deepEqual(f.started[0].args, [
    'run', '--standalone', '--session', nativeId, '-m', 'qa/fixture', '--format', 'json', '--auto', '--', '--literal hello',
  ]);
  assert.equal(f.started.length, 1);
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
  assert.ok(f.started[0].args.includes(nativeId));
});
