import assert from 'node:assert/strict';
import { test } from 'node:test';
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
for (const operation of ['append', 'steer', 'rejected-steer', 'stop']) {
  test(`Claude SDK handles ${operation} with a background report pending`, { timeout: 15000 }, async (t) => {
    const { actions, context, children } = await fixtureRuntime(t);
    assert.equal((await actions.openSession(open, context)).ok, true);
    const prompt = operation === 'rejected-steer' ? 'background-rejected-steer' : 'background-await-input';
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
    if (operation === 'rejected-steer') {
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
