import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ClaudeSdkTurnInputState, createSdkUserMessage } from '../../src/sdk/turn-input-state.ts';
import { fixtureRuntime, open, turn } from './adapter-fixture.mjs';

test('Claude SDK drains reports before native idle and treats early stream closure as a failure', { timeout: 15000 }, async (t) => {
  for (const scenario of ['level-first', 'edge-first', 'disconnect']) {
    const { actions, context, children } = await fixtureRuntime(t);
    assert.equal((await actions.openSession(open, context)).ok, true);
    const events = await Array.fromAsync(actions.startTurn({ ...turn, prompt: 'background-' + scenario }, context));
    assert.equal(children.length, 1, scenario);
    assert.equal(children[0].exitRead, true, scenario);
    assert.deepEqual(events.filter(({ type }) => type === 'output').map(({ text }) => text),
      scenario === 'disconnect' ? ['external-runtime-used'] : ['external-runtime-used', '\n\nparent collected the report']);
    assert.equal(events.filter(({ type }) => type === 'done').length, 1, scenario);
    assert.equal(events.at(-1)?.outcome, scenario === 'disconnect' ? 'failed' : 'completed', scenario);
    if (scenario === 'disconnect') assert.equal(events.at(-1)?.errorCode, 'claude_sdk_turn_failed');
  }
});

for (const scenario of ['multiple', 'ambient']) {
  test(`Claude SDK finishes after native idle with ${scenario} background tasks`, { timeout: 15000 }, async (t) => {
    const { actions, context, children } = await fixtureRuntime(t);
    assert.equal((await actions.openSession(open, context)).ok, true);
    const events = await Array.fromAsync(actions.startTurn({ ...turn, prompt: `background-${scenario}` }, context));
    assert.deepEqual(events.filter(({ type }) => type === 'output').map(({ text }) => text), [
      'external-runtime-used', '\n\nboth reports collected',
    ]);
    assert.equal(events.filter(({ type }) => type === 'done').length, 1);
    assert.equal(events.at(-1)?.outcome, 'completed');
    assert.equal(children[0].exitRead, true);
  });
}
for (const operation of ['append', 'steer', 'rejected-steer', 'stalled-steer', 'stop']) {
  test(`Claude SDK handles ${operation} with a background report pending`, { timeout: 15000 }, async (t) => {
    const { actions, context, children } = await fixtureRuntime(t);
    assert.equal((await actions.openSession(open, context)).ok, true);
    const rejected = operation === 'rejected-steer' || operation === 'stalled-steer';
    const prompt = rejected ? `background-${operation}` : 'background-await-input';
    const events = actions.startTurn({ ...turn, prompt }, context);
    let next;
    do {
      next = await events.next();
      assert.equal(next.done, false, 'the primary result must keep the query open');
    } while (next.value.type !== 'output' || next.value.text.trim() !== 'child report pending');

    if (operation === 'stop') {
      assert.deepEqual(await actions.cancel(turn), { ok: true });
      assert.deepEqual(await Array.fromAsync(events), [{ type: 'done', outcome: 'cancelled' }]);
      assert.equal(children[0].exitRead, true);
      return;
    }
    const append = { ...turn, deliveryId: 'background-supplement', text: 'include this correction' };
    if (rejected) {
      const rejected = { ...append, deliveryId: 'refused-steer', text: 'steer rejected', force: true };
      assert.deepEqual(await actions.input(rejected), { status: 'rejected', reason: 'provider_rejected' });
    }
    assert.deepEqual(await actions.input({ ...append, force: operation === 'steer' }), { status: 'accepted' });
    const tail = await Array.fromAsync(events);
    assert.deepEqual(tail.filter(({ type }) => type === 'input_read'), [{ type: 'input_read', deliveryId: append.deliveryId }]);
    assert.deepEqual(tail.filter(({ type }) => type === 'output').map(({ text }) => text), ['\n\nparent collected the report']);
    assert.equal(tail.at(-1)?.outcome, 'completed');
    assert.equal(children.length, 1);
    assert.equal(children[0].exitRead, true);
    const written = children[0].written;
    assert.deepEqual(written.filter(({ type }) => type === 'user').map(({ message }) => message.content[0].text), [
      prompt, append.text,
    ]);
    assert.equal(written.filter(({ request }) => request?.subtype === 'interrupt').length, operation === 'append' ? 0 : 1);
  });
}

for (const dequeued of [false, true]) {
  test(`an older Claude queue snapshot preserves a newer ${dequeued ? 'dequeued' : 'buffered'} input`, async () => {
    const state = new ClaudeSdkTurnInputState();
    const queue = state.input[Symbol.asyncIterator]();
    const primary = createSdkUserMessage('primary', 'native-thread');
    const supplement = createSdkUserMessage('supplement', 'native-thread');
    assert.ok(state.push(primary));
    await queue.next();
    assert.ok(state.push(supplement));
    if (dequeued) await queue.next();
    assert.equal(state.settleResult({ user_message_uuid: primary.uuid, queued_turn_count: 0 }), false);
    state.observeSessionState({ type: 'system', subtype: 'session_state_changed', state: 'idle' });
    assert.equal(state.isAccepting, true);
    if (!dequeued) assert.equal((await queue.next()).value.uuid, supplement.uuid);
    assert.equal(state.settleResult({ user_message_uuid: supplement.uuid, queued_turn_count: 0 }), true);
    assert.equal((await queue.next()).done, true);
  });
}

test('provider-owned task results preserve sent input and one coalesced user result settles its exact sends', async () => {
  const state = new ClaudeSdkTurnInputState();
  const queue = state.input[Symbol.asyncIterator]();
  const inputs = ['primary', 'first append', 'second append'].map((text) => createSdkUserMessage(text, 'native-thread'));
  for (const input of inputs) {
    assert.ok(state.push(input));
    await queue.next();
  }
  state.observeSessionState({ type: 'system', subtype: 'session_state_changed', state: 'idle' });
  assert.equal(state.settleResult({ origin: { kind: 'task-notification' }, queued_turn_count: 0 }), false);
  assert.deepEqual(state.providerOwnedInputIds(), inputs.map(({ uuid }) => uuid));
  state.beginDispatch();
  assert.equal(state.settleResult({ user_message_uuids: inputs.map(({ uuid }) => uuid), queued_turn_count: 0 }), false);
  assert.equal(state.isAccepting, true);
  assert.equal(state.finishDispatch(), true);
  assert.equal((await queue.next()).done, true);
});
