// Initial empty storage is not an owner transition: keep the interactions the new body already accepted.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { body, flush } from './living-world-mount-fixture.mjs';

function takeBall(b) {
  const x = b.engine.ball.x * b.engine.view.k;
  const y = b.engine.view.floorY - b.engine.ball.h * b.engine.view.k;
  b.pointer('pointerdown', x, y);
  b.pointer('pointermove', x - 220, y - 100);
  b.step(3);
  assert.equal(b.engine.ball.held, true);
  return [x - 220, y - 100];
}

for (const held of [true, false]) {
  test(`a first not_found preserves a ball already ${held ? 'held' : 'thrown'} while the read was pending`, async () => {
    let answer;
    const b = await body([() => new Promise(resolve => { answer = resolve; })], { waitForRead: false });
    const point = takeBall(b);
    if (!held) b.pointer('pointerup', ...point);
    const before = b.engine.snapshot().ball;
    assert.notEqual(before.x, 0.78, 'the ball has left its default position');
    answer({ kind: 'scene', status: 'not_found' });
    await b.started;
    await flush();
    assert.equal(b.engine.ball.held, held);
    assert.equal(b.engine.ball.fresh, !held);
    assert.deepEqual(b.engine.snapshot().ball, before);
    assert.deepEqual(b.reports()[0].snapshot.ball, before, 'the first archive starts from this body’s actual scene');
    if (held) {
      b.pointer('pointerup', ...point);
      assert.equal(b.engine.ball.held, false, 'the same pointer still owns its eventual release');
      assert.equal(b.engine.ball.fresh, true);
    }
  });
}

test('a failed initial read keeps playing without writing; a later initial empty result keeps that interaction', async () => {
  let answer;
  const b = await body([() => new Promise(resolve => { answer = resolve; }), { kind: 'scene', status: 'not_found' }], { waitForRead: false });
  const point = takeBall(b);
  const before = b.engine.snapshot().ball;
  answer({ kind: 'scene', status: 'error', reason: 'unavailable' });
  await b.started;
  assert.equal(b.host.mode, 'unsaved');
  assert.equal(b.engine.ball.held, true);
  assert.equal(b.reports().length, 0);
  b.retry();
  await flush();
  assert.equal(b.host.mode, 'saved');
  assert.equal(b.engine.ball.held, true);
  assert.deepEqual(b.reports()[0].snapshot.ball, before);
  b.pointer('pointerup', ...point);
  assert.equal(b.engine.ball.fresh, true);
});
