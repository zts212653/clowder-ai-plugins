import assert from 'node:assert/strict';
import { test } from 'node:test';
import { capacityDelays, createCapacityCheckpoint } from '../../src/app-server/capacity-checkpoint.mjs';
import { fixture, member, nativeThread, nativeTurn, turn } from './fixture.mjs';

const open = { ...member, resume: { nativeSessionId: nativeThread } };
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
  const recorded = [];
  const context = withRecorder(f, async (receipt) => recorded.push(receipt));
  assert.equal((await f.actions.openSession(open, context)).ok, true);
  const events = await Array.fromAsync(f.actions.startTurn(turn, context));
  assert.deepEqual(events, [
    { type: 'native_bound', nativeSessionId: nativeThread },
    {
      type: 'output', text: 'Recovered successfully.',
      message: { nativeId: 'recovered-output', nativeTurnId: 'continued-turn', channel: 'unknown', complete: false, textMode: 'append' },
    },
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
    additionalContext: { 'cat-cafe.capacity-recovery': { kind: 'application', value: recorded[0].nativeInstruction } },
  });
  assert.equal(starts, 2);
});

test('a continuation ACK reusing the failed turn ID is terminal on the original process', async (t) => {
  let starts = 0;
  const f = fixture({ onTurnStart({ reply, send }) {
    starts++;
    reply({ turn: { id: nativeTurn, status: 'inProgress', items: [] } });
    send(terminal(nativeTurn, 'failed', overload));
  } });
  t.after(() => f.stop());
  const context = withRecorder(f, async () => {});
  assert.equal((await f.actions.openSession(open, context)).ok, true);
  const events = await Array.fromAsync(f.actions.startTurn(turn, context));
  assert.equal(events.at(-1).outcome, 'failed');
  assert.equal(starts, 2);
  assert.equal(f.starts.length, 1);
  assert.equal(f.processes[0].lifecycle.terminated, true);
});

test('the exact Host grant and exact provider cause gate the continuation', async (t) => {
  for (const [name, authorized, error] of [
    ['no authority', false, overload],
    ['different provider cause', true, { ...overload, codexErrorInfo: 'other' }],
  ]) {
    await t.test(name, async (caseTest) => {
      const f = fixture({ onTurnStart({ reply, send }) {
        reply({ turn: { id: nativeTurn, status: 'inProgress', items: [] } });
        send(terminal(nativeTurn, 'failed', error));
      } });
      caseTest.after(() => f.stop());
      const context = authorized ? withRecorder(f, async () => assert.fail('unexpected recovery')) : f.context;
      assert.equal((await f.actions.openSession(open, context)).ok, true);
      const events = await Array.fromAsync(f.actions.startTurn(turn, context));
      assert.equal(events.at(-1).outcome, 'failed');
      assert.equal(f.processes[0].writes.filter(({ method }) => method === 'turn/start').length, 1);
    });
  }
});

test('owner cancellation during the recovery wait never sends a second prompt or interrupts the failed ID', async (t) => {
  const f = fixture({ onTurnStart({ reply, send }) {
    reply({ turn: { id: nativeTurn, status: 'inProgress', items: [] } });
    send(terminal(nativeTurn, 'failed', overload));
  } });
  t.after(() => f.stop());
  const context = withRecorder(f, async () => assert.fail('unexpected recovery after cancellation'));
  assert.equal((await f.actions.openSession(open, context)).ok, true);
  const stream = f.actions.startTurn(turn, context);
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

const publicPlan = {
  method: 'turn/plan/updated', params: { threadId: nativeThread, turnId: nativeTurn, plan: [
    { step: 'Gather exact evidence', status: 'completed' },
    { step: 'Verify the original fixture', status: 'inProgress' },
    { step: 'Publish the verdict', status: 'pending' },
  ] },
};
const rootItem = (stage, item) => ({ method: 'item/' + stage, params: { threadId: nativeThread, turnId: nativeTurn, item } });
const command = { type: 'commandExecution', id: 'native-command', command: 'fixture sensitive command argument' };
const toolStart = rootItem('started', { ...command, status: 'inProgress' });
const toolDone = rootItem('completed', { ...command, status: 'completed', exitCode: 0 });
const withRecorder = (f, recordContinuation) => ({
  ...f.context, nativeRuntime: { ...f.context.nativeRuntime, recordContinuation },
});

test('the bounded recovery instruction keeps whole Unicode characters', () => {
  const checkpoint = createCapacityCheckpoint(nativeThread);
  checkpoint.observe({ ...publicPlan, params: { ...publicPlan.params, plan: [
    { step: 'a'.repeat(159) + '😼rest', status: 'inProgress' },
  ] } }, nativeTurn);
  assert.equal(checkpoint.instruction().isWellFormed(), true);
  assert.match(checkpoint.instruction(), new RegExp('step: ' + 'a'.repeat(159) + '\\. Do not'));
});

test('F299 records the exact next unfinished step after the matched tool completes on the original wire', async (t) => {
  const writes = [];
  const f = fixture({ onTurnStart({ message, reply, send }) {
    writes.push(message);
    const id = writes.length === 1 ? nativeTurn : 'recovered-turn';
    reply({ turn: { id, status: 'inProgress', items: [] } });
    if (writes.length === 1) {
      for (const frame of [publicPlan, toolStart, toolDone]) send(frame);
      send(terminal(id, 'failed', overload));
    } else send(terminal(id, 'completed'));
  } });
  t.after(() => f.stop());
  const receipts = [];
  const context = withRecorder(f, async (receipt) => {
    assert.equal(writes.length, 1);
    receipts.push(receipt);
  });
  assert.equal((await f.actions.openSession(open, context)).ok, true);
  const events = await Array.fromAsync(f.actions.startTurn(turn, context));
  assert.equal(events.at(-1).outcome, 'completed');
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].boundaryReason, 'provider_capacity_recovery');
  assert.match(receipts[0].nativeInstruction, /Verify the original fixture/u);
  assert.doesNotMatch(receipts[0].nativeInstruction, /Gather exact evidence|Publish the verdict|sensitive command argument/u);
  assert.deepEqual(writes[1].params, { ...writes[0].params, input: [], additionalContext: {
    'cat-cafe.capacity-recovery': { kind: 'application', value: receipts[0].nativeInstruction },
  } });
  assert.equal(f.starts.length, 1);
});

test('pending or unknown side effects and complete tools without an exact current checkpoint leave one delivery', async (t) => {
  for (const [name, frames] of [
    ['pending tool', [publicPlan, toolStart]],
    ['unmatched completion', [publicPlan, toolDone]],
    ['failed command', [publicPlan, toolStart, rootItem('completed', { ...command, status: 'completed', exitCode: 1 })]],
    ['unknown tool', [publicPlan, rootItem('started', { id: 'alien', type: 'unknownTool', status: 'inProgress' })]],
    ['no progress', [toolStart, toolDone]],
  ]) {
    await t.test(name, async (caseTest) => {
      let writes = 0;
      const f = fixture({ onTurnStart({ reply, send }) {
        writes++;
        reply({ turn: { id: nativeTurn, status: 'inProgress', items: [] } });
        for (const frame of frames) send(frame);
        send(terminal(nativeTurn, 'failed', overload));
      } });
      caseTest.after(() => f.stop());
      const context = withRecorder(f, async () => assert.fail('unsafe recovery reached F299'));
      assert.equal((await f.actions.openSession(open, context)).ok, true);
      const events = await Array.fromAsync(f.actions.startTurn(turn, context));
      assert.equal(events.at(-1).outcome, 'failed');
      assert.equal(writes, 1);
    });
  }
});

test('the four recovery writes share one exact context and publish only the final exhausted failure', { timeout: 45_000 }, async (t) => {
  assert.deepEqual(capacityDelays, [1_000, 3_000, 8_000, 15_000]);
  const writes = [];
  const f = fixture({ onTurnStart({ message, reply, send }) {
    writes.push(message);
    const id = 'native-attempt-' + writes.length;
    reply({ turn: { id, status: 'inProgress', items: [] } });
    send(terminal(id, 'failed', overload));
  } });
  t.after(() => f.stop());
  const recorded = [];
  const context = withRecorder(f, async (receipt) => recorded.push(receipt));
  assert.equal((await f.actions.openSession(open, context)).ok, true);
  const events = await Array.fromAsync(f.actions.startTurn(turn, context));
  assert.equal(writes.length, 5);
  assert.equal(recorded.length, 4);
  assert.ok(writes.slice(1).every(({ params }) => !params.input.length &&
    params.additionalContext['cat-cafe.capacity-recovery'].value === recorded[0].nativeInstruction));
  assert.deepEqual(events.filter(event => event.type === 'done'), [{
    type: 'done',
    outcome: 'failed',
    nativeTurnEvidence: { nativeSessionId: nativeThread, failure: { reasonCode: 'server_overloaded' } },
  }]);
  assert.equal(f.starts.length, 1);
});

test('record rejection, cancellation and late native tool activity fence a held recovery proposal', async (t) => {
  for (const outcome of ['rejected', 'cancelled', 'late-tool']) {
    await t.test(outcome, async (caseTest) => {
      const recording = Promise.withResolvers();
      const recorded = Promise.withResolvers();
      let writes = 0;
      const f = fixture({ onTurnStart({ reply, send }) {
        writes++;
        reply({ turn: { id: nativeTurn, status: 'inProgress', items: [] } });
        send(terminal(nativeTurn, 'failed', overload));
      } });
      caseTest.after(() => f.stop());
      const context = withRecorder(f, async () => { recording.resolve(); await recorded.promise; });
      assert.equal((await f.actions.openSession(open, context)).ok, true);
      const streaming = Array.fromAsync(f.actions.startTurn(turn, context));
      await recording.promise;
      assert.equal(writes, 1);
      if (outcome === 'rejected') recorded.reject(new Error('F299 failed closed'));
      else {
        if (outcome === 'cancelled') await f.actions.cancel(turn);
        else {
          f.processes[0].send(toolStart);
          await new Promise(setImmediate);
        }
        recorded.resolve();
      }
      const events = await streaming;
      assert.equal(events.at(-1).outcome, outcome === 'cancelled' ? 'cancelled' : 'failed');
      assert.equal(writes, 1);
    });
  }
});
