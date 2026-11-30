// Landy 11-28 (F336 home thread #003451): 「点它也呼唤不出任何的跟它沟通」. A quick click on him is a call: it
// opens the same menu as a context click (chat, call, ...). Holding him is still petting him.
import assert from 'node:assert/strict';
import test from 'node:test';
import { world } from './living-world-fixture.mjs';

function sittingAway(w) {
  Object.assign(w.engine.cat, { x: 700, clip: 'fs-idle', i: 0, acc: 0, wall: null, hide: null });
  Object.assign(w.engine.ball, { x: 1500, h: w.engine.K.BR, held: false, pin: false, ceil: false, vx: 0, vh: 0 });
  return w.engine;
}
function bodyPoint(engine) {
  const [x, y, width, height] = engine.catRect();
  return [x + width / 2, y + height * 0.7];
}

test('a quick click on him is a call: pointerUp says click and no hearts are sent', () => {
  const w = world();
  const engine = sittingAway(w);
  const [x, y] = bodyPoint(engine);
  assert.equal(engine.catHit(x, y), true);
  assert.ok(['pet', 'hat'].includes(engine.pointerDown(x, y)));
  w.run(120);
  assert.equal(engine.pointerUp(), 'click');
  assert.equal(engine.hearts.length, 0);
  assert.ok(!engine.cat.pet && !engine.cat.rub, 'the rua ends as it does on any release');
});

test('holding him is petting: a long press ends as a pet, not a call', () => {
  const w = world();
  const engine = sittingAway(w);
  const [x, y] = bodyPoint(engine);
  engine.pointerDown(x, y);
  w.run(700);
  assert.notEqual(engine.pointerUp(), 'click');
});

test('a quick press that moves is a stroke, not a call', () => {
  const w = world();
  const engine = sittingAway(w);
  const [x, y] = bodyPoint(engine);
  engine.pointerDown(x, y);
  w.run(60);
  engine.pointerMove(x + 40, y);
  w.run(60);
  assert.notEqual(engine.pointerUp(), 'click');
});

test('a quick click on the ball or on the desktop is not a call', () => {
  const w = world();
  const engine = sittingAway(w);
  engine.pointerDown(...w.ballAt());
  w.run(80);
  assert.notEqual(engine.pointerUp(), 'click');
  engine.pointerDown(5, 5);
  w.run(80);
  assert.notEqual(engine.pointerUp(), 'click');
});
