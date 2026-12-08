import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, member, turn } from './fixture.mjs';

const threadId = '87af1625-0b14-4b2e-8a38-02e43ed38635';
const open = { ...member, resume: { nativeSessionId: threadId }, waitForActiveWriter: true };
const busy = { error: { code: -32600, message: `thread ${threadId} already has an active writer` } };
const missing = { error: { code: -32600, message: `no rollout found for thread id ${threadId}` } };
const conflict = { ok: false, code: 'failed', reason: 'Codex native thread resume stopped after writer contention' };

test('the worker waits for the exact writer on one admitted connection and never starts a replacement', async (t) => {
  const f = fixture({ resumeThread: threadId, resumeFrames: [busy] });
  t.after(() => f.stop());
  assert.deepEqual(await f.actions.openSession(open, f.context), {
    ok: true, binding: { state: 'bound', nativeSessionId: threadId },
  });
  const [wire] = f.processes;
  assert.equal(f.starts.length, 1);
  assert.deepEqual(wire.writes.map(({ method }) => method),
    ['initialize', 'initialized', 'config/read', 'thread/resume', 'thread/resume']);
  assert.deepEqual(wire.writes[3].params, wire.writes[4].params);
  assert.equal(wire.writes[4].params.threadId, threadId);
  assert.equal(wire.lifecycle.ended, false);
  assert.deepEqual(await f.actions.release(open), { ok: true });
  assert.equal(wire.lifecycle.ended, true);
});

test('a missing rollout after contention cannot authorize start, but an immediately missing rollout still can', async (t) => {
  const f = fixture({ resumeFrames: [busy, missing, missing] });
  t.after(() => f.stop());
  assert.deepEqual(await f.actions.openSession(open, f.context), conflict);
  const [wire] = f.processes;
  assert.equal(wire.lifecycle.ended, true);
  assert.deepEqual(wire.writes.slice(3).map(({ method }) => method), ['thread/resume', 'thread/resume']);
  assert.equal((await f.actions.openSession(open, f.context)).code, 'resume_unavailable');
});

test('writer retry requires Host authority and an exact provider RPC rejection for the selected thread', async (t) => {
  const other = { error: { ...busy.error, message: 'thread foreign already has an active writer' } };
  const wrongCode = { error: { ...busy.error, code: -32603 } };
  const f = fixture({ resumeFrames: [busy, other, wrongCode] });
  t.after(() => f.stop());
  assert.deepEqual(await f.actions.openSession({ ...open, waitForActiveWriter: false }, f.context), conflict);
  assert.equal((await f.actions.openSession(open, f.context)).code, 'failed');
  assert.equal((await f.actions.openSession(open, f.context)).code, 'failed');
  assert.equal(f.starts.length, 3);
  assert.ok(f.processes.every((wire) => wire.writes.filter(({ method }) => method === 'thread/resume').length === 1));
});

test('after the first busy reply, an activation abort closes the wire even during a pending retry', { timeout: 5_000 }, async (t) => {
  const retry = Promise.withResolvers();
  let attempts = 0;
  const f = fixture({ resumeFrames: [busy, null], onResume() {
    if (++attempts === 2) retry.resolve();
  } });
  t.after(() => f.stop());
  const cancel = new AbortController();
  const opening = f.actions.openSession(open, { ...f.context, signal: cancel.signal });
  await Promise.race([retry.promise, opening.then(() => assert.fail('resume settled before the accepted retry'))]);
  const [wire] = f.processes;
  cancel.abort();
  assert.deepEqual(await opening, conflict);
  assert.equal(wire.lifecycle.ended, true);
  assert.equal(f.starts.length, 1);
  assert.deepEqual(await Array.fromAsync(f.actions.startTurn(turn, f.context)), [
    { type: 'done', outcome: 'failed', errorCode: 'codex_app_server_unavailable' },
  ]);
});

test('same-wire contention wait ends at its bounded deadline', async (t) => {
  const timeout = AbortSignal.timeout;
  const timer = t.mock.method(AbortSignal, 'timeout', (ms) => timeout(ms === 60_000 ? 20 : ms));
  const f = fixture({ resumeFrames: [busy] });
  t.after(() => f.stop());
  assert.deepEqual(await f.actions.openSession(open, f.context), conflict);
  assert.deepEqual(timer.mock.calls.map(({ arguments: args }) => args), [[60_000]]);
  assert.equal(f.starts.length, 1);
  assert.equal(f.processes[0].lifecycle.ended, true);
});
