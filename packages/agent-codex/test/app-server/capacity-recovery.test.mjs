import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, member, nativeThread, nativeTurn, turn } from './fixture.mjs';

const open = { ...member, resume: { nativeSessionId: nativeThread } };
const recovery = 'Continue only the interrupted turn.';
const authorizedTurn = { ...turn, capacityRecoveryContext: recovery };
const overload = {
  codexErrorInfo: 'serverOverloaded',
  message: 'Selected model is at capacity. Please try a different model.',
};
const terminal = (id, status, error, threadId = nativeThread) => ({
  method: 'turn/completed', params: { threadId, turn: { id, status, error, items: [] } },
});

test('continues on the accepted saved wire without replaying prompt or native tools', { timeout: 5_000 }, async (t) => {
  let starts = 0;
  const f = fixture({ onTurnStart({ reply, send }) {
    const id = ++starts === 1 ? nativeTurn : 'continued-turn';
    reply({ turn: { id, status: 'inProgress' } });
    if (starts === 1) send(terminal(id, 'failed', overload));
    else {
      send(terminal(nativeTurn, 'failed', overload));
      send({
        method: 'item/agentMessage/delta',
        params: { threadId: nativeThread, turnId: id, itemId: 'recovered-output', delta: 'Recovered successfully.' },
      });
      send(terminal(id, 'completed'));
    }
  } });
  t.after(() => f.stop());
  assert.equal((await f.actions.openSession(open, f.context)).ok, true);
  const events = await Array.fromAsync(f.actions.startTurn(authorizedTurn, f.context));
  assert.deepEqual(events, [
    { type: 'native_bound', nativeSessionId: nativeThread },
    { type: 'output', text: 'Recovered successfully.' },
    { type: 'done', outcome: 'completed' },
  ]);
  assert.equal(f.starts.length, 1);
  const { writes } = f.processes[0];
  assert.equal(writes.filter(({ method }) => method === 'thread/resume').length, 1);
  assert.equal(writes.filter(({ method }) => method === 'thread/start').length, 0);
  const [original, continuation] = writes.filter(({ method }) => method === 'turn/start');
  assert.ok(original.params.input[0].text.includes(turn.prompt));
  assert.deepEqual(continuation.params, {
    ...original.params,
    input: [],
    additionalContext: { 'cat-cafe.capacity-recovery': { kind: 'application', value: recovery } },
  });
  assert.equal(starts, 2);
});

test('capacity failed again or an incorrect continuation ACK is terminal on the original process', async (t) => {
  for (const id of ['continued-turn', nativeTurn]) {
    await t.test(id, async (caseTest) => {
      let starts = 0;
      const f = fixture({ onTurnStart({ reply, send }) {
        const accepted = ++starts === 1 ? nativeTurn : id;
        reply({ turn: { id: accepted, status: 'inProgress' } });
        send(terminal(accepted, 'failed', overload));
      } });
      caseTest.after(() => f.stop());
      assert.equal((await f.actions.openSession(open, f.context)).ok, true);
      const events = await Array.fromAsync(f.actions.startTurn(authorizedTurn, f.context));
      assert.equal(events.at(-1).outcome, 'failed');
      assert.equal(starts, 2);
      assert.equal(f.starts.length, 1);
      if (id === nativeTurn) assert.equal(f.processes[0].lifecycle.terminated, true);
    });
  }
});

test('grant, exact provider cause, and prior output gate the continuation', async (t) => {
  for (const [name, input, error, visible] of [
    ['no authority', turn, overload, false],
    ['different provider cause', authorizedTurn, { ...overload, codexErrorInfo: 'other' }, false],
    ['visible output', authorizedTurn, overload, true],
  ]) {
    await t.test(name, async (caseTest) => {
      const f = fixture({ onTurnStart({ reply, send }) {
        reply({ turn: { id: nativeTurn, status: 'inProgress' } });
        if (visible) send({
          method: 'item/agentMessage/delta',
          params: { threadId: nativeThread, turnId: nativeTurn, itemId: 'first-output', delta: 'Keep first output.' },
        });
        send(terminal(nativeTurn, 'failed', error));
      } });
      caseTest.after(() => f.stop());
      assert.equal((await f.actions.openSession(open, f.context)).ok, true);
      const events = await Array.fromAsync(f.actions.startTurn(input, f.context));
      assert.equal(events.at(-1).outcome, 'failed');
      assert.equal(f.processes[0].writes.filter(({ method }) => method === 'turn/start').length, 1);
    });
  }
});

test('owner cancellation during the recovery wait never sends a second prompt or interrupts the failed ID', async (t) => {
  const f = fixture({ onTurnStart({ reply, send }) {
    reply({ turn: { id: nativeTurn, status: 'inProgress' } });
    send(terminal(nativeTurn, 'failed', overload));
  } });
  t.after(() => f.stop());
  assert.equal((await f.actions.openSession(open, f.context)).ok, true);
  const stream = f.actions.startTurn(authorizedTurn, f.context);
  assert.equal((await stream.next()).value.type, 'native_bound');
  const closing = stream.next();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(await f.actions.cancel(turn), { ok: true });
  assert.deepEqual((await closing).value, { type: 'done', outcome: 'cancelled' });
  await stream.return();
  assert.equal(f.processes[0].writes.filter(({ method }) => method === 'turn/start').length, 1);
  assert.equal(f.processes[0].writes.some(({ method }) => method === 'turn/interrupt'), false);
  assert.equal(f.processes[0].lifecycle.terminated, true);
});
