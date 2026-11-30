// Landy 11-28 (F336 home thread #003451): 「点它也呼唤不出任何的跟它沟通」. A quick click on him is a call: it
// opens the same menu as a context click (chat, call, ...). Holding him is still petting him.
import assert from 'node:assert/strict';
import test from 'node:test';
import { BOX } from '../src/living-world/constants.mjs';
import { KNOWN_SCENE_FIELDS } from '../src/living-world/host-client.mjs';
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

test('he can be called whatever he is doing: walking, on the wall, grooming, daydreaming (Terra #267 P2)', () => {
  for (const clip of ['stalk', 'climb', 'ss-groom', 'loaf-daydream']) {
    const w = world();
    const engine = sittingAway(w);
    Object.assign(engine.cat, { clip, i: 0 });
    const [x, y] = bodyPoint(engine);
    assert.equal(engine.menuHit(x, y), true, `${clip}: the press is on him`);
    const took = engine.pointerDown(x, y);
    w.run(120);
    assert.equal(engine.pointerUp(), 'click', `${clip}: a quick click calls him (took ${took})`);
    assert.equal(engine.hearts.length, 0);
  }
});

test('a long press or a stroke on him while he is busy is not a call, and does not stop what he is doing', () => {
  const w = world();
  const engine = sittingAway(w);
  Object.assign(engine.cat, { clip: 'ss-groom', i: 0 });
  const [x, y] = bodyPoint(engine);
  engine.pointerDown(x, y);
  w.run(400);
  assert.notEqual(engine.pointerUp(), 'click');
  const v = world();
  const busy = sittingAway(v);
  Object.assign(busy.cat, { clip: 'loaf-daydream', i: 0 });
  const [bx, by] = bodyPoint(busy);
  busy.pointerDown(bx, by);
  busy.pointerMove(bx + 40, by);
  v.run(80);
  assert.notEqual(busy.pointerUp(), 'click');
  assert.equal(busy.cat.clip, 'loaf-daydream', 'his daydream goes on');
});

test('busy in front of the box (walking, grooming, daydreaming): a press on him is his, never the box\'s; the box outside him is still taken (Terra #267 round 2 P2)', () => {
  for (const clip of ['stalk', 'ss-groom', 'loaf-daydream']) {
    const setup = () => {
      const w = world();
      const engine = sittingAway(w);
      engine.setSceneFields(KNOWN_SCENE_FIELDS);
      engine.sceneKept = () => true;
      Object.assign(engine.cat, { clip, i: 0, x: BOX.x + BOX.w / 2 });   // over the right half of the box
      return { w, engine };
    };
    const { w, engine } = setup();
    const grip = engine.boxGrip(), [cx, cy, cw, ch] = engine.catRect();
    const x = (Math.max(cx, grip.x) + Math.min(cx + cw, grip.x + grip.width)) / 2;
    const y = (Math.max(cy, grip.y) + Math.min(cy + ch, grip.y + grip.height)) / 2;
    assert.ok(engine.menuHit(x, y) && engine.boxHit(x, y), `${clip}: a point on him and on the box`);
    assert.equal(engine.pointerDown(x, y), 'call', clip);
    w.run(120);
    assert.equal(engine.pointerUp(), 'click', `${clip}: a quick press calls him`);
    assert.equal(engine.box.held, false);

    const long = setup();
    assert.equal(long.engine.pointerDown(x, y), 'call');
    long.engine.pointerMove(x + 200, y);
    long.w.run(400);
    assert.notEqual(long.engine.pointerUp(), 'click', `${clip}: a long press or a stroke is no call`);
    assert.equal(long.engine.box.x, BOX.x, `${clip}: and it never takes the box`);

    const outside = setup();
    const r = outside.engine.catRect(), g = outside.engine.boxGrip();
    const px = g.x + 4, py = g.y + g.height / 2;
    assert.ok(px < r[0] && outside.engine.boxHit(px, py), `${clip}: a point on the box, left of him`);
    assert.equal(outside.engine.pointerDown(px, py), 'box', `${clip}: the box outside him is still taken`);
    outside.engine.pointerMove(px + 100, py);
    outside.engine.pointerUp();
    assert.ok(outside.engine.box.x > BOX.x);
  }
});
