// Landy's 11-28 desktop tryout (F336 home thread #003451, #003540): the ball under his body could not be taken, and a
// ball stuck in the ceiling corner sent him the long way round, up the far wall and across the whole screen.
import assert from 'node:assert/strict';
import test from 'node:test';
import { REACH_FROM_WALL } from '../src/living-world/constants.mjs';
import { world } from './living-world-fixture.mjs';

function sitting(w, x) {
  Object.assign(w.engine.cat, { x, clip: 'fs-idle', i: 0, acc: 0, wall: null, hide: null });
  return w.engine;
}

test('a press on the ball takes the ball, even where his body covers it', () => {
  const w = world();
  const engine = sitting(w, 700);
  Object.assign(engine.ball, { x: 700, h: engine.ball.h, vx: 0, vh: 0, held: false, pin: false, ceil: false });
  const [x, y] = w.ballAt();
  assert.equal(engine.catHit(x, y), true, 'the ball is drawn where his body is');
  assert.equal(engine.pointerDown(x, y), 'ball');
  assert.equal(engine.ball.held, true);
});

test('the ball on the floor is drawn in front of him, except while his paw is on it', () => {
  const w = world();
  const engine = sitting(w, 700);
  const { BR } = engine.K;
  Object.assign(engine.ball, { x: 700, pin: false });
  assert.equal(engine.ballInFront(), true);
  Object.assign(engine.ball, { pin: true, pinOff: 0 });
  assert.equal(engine.ballInFront(), false, 'pressed under his paw: the paw is on top');
  Object.assign(engine.ball, { pin: true, pinOff: -BR * 3 });
  assert.equal(engine.ballInFront(), true, 'squashed under his body: you see it squash');
});

test('a ball stuck against the ceiling stays where he can reach it from the nearer wall', () => {
  const w = world();
  const engine = sitting(w, 200);
  const k = engine.view.k;
  for (const target of [60, engine.view.worldW - 60]) {
    Object.assign(engine.ball, { x: target, h: engine.view.CEIL - engine.K.BR, held: true, ceil: false });
    engine.pointerDown(...w.ballAt());
    engine.ptr.hist = [[target * k, 0, w.now()]];
    engine.pointerUp();
    assert.equal(engine.ball.ceil, true);
    const fromWall = Math.min(engine.ball.x, engine.view.worldW - engine.ball.x);
    assert.ok(fromWall >= REACH_FROM_WALL, `stuck ${fromWall} from the wall`);
  }
});

test('for a ball stuck near the left corner he climbs the left wall, not the right one', () => {
  const w = world();
  const engine = sitting(w, 300);
  Object.assign(engine.ball, { x: REACH_FROM_WALL, h: engine.view.CEIL - engine.K.BR, ceil: true, held: false, vx: 0, vh: 0, fresh: true, relAt: w.now() });
  let wall = null;
  w.run(30_000, () => { if (!wall && engine.cat.wall) wall = engine.cat.wall; });
  assert.equal(wall, 'L');
});

test('a corner ball saved by an older body, and a screen that narrows, both leave it within his reach', async () => {
  const { saved } = await import('./living-world-fixture.mjs');
  const w = world();
  const engine = w.engine;
  engine.restoreScene(saved({ ball: { x: 0.02, h: 1, ceil: true } }));
  assert.ok(engine.ball.x >= REACH_FROM_WALL, `restored ${engine.ball.x} from the wall`);
  engine.layout(700, 860);
  const fromWall = Math.min(engine.ball.x, engine.view.worldW - engine.ball.x);
  assert.ok(engine.ball.ceil && fromWall >= Math.min(REACH_FROM_WALL, engine.view.worldW / 2), `after narrowing ${fromWall}`);
});
