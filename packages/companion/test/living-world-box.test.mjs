// 小导演's box on the desktop (F336, Landy 11-28: where you put the box is kept): you can take it and move it along the
// floor while the Host stores it and this body's scene is read; what is saved is where it was put down, never where your
// hand has it (Terra #267 round 2 P1, the card's rule, kept for the director).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AREA, boxX, gripPoint, saved, world } from './living-world-fixture.mjs';

/** He sits at 0.75 of the floor, the box at 0.2: well apart. */
function apart(options) {
  const w = world(options);
  w.engine.restoreScene(saved({ pose: { hub: 'FS', facing: 'left', x: 0.75 }, ball: null, paper: null, box: { x: 0.2 } }));
  w.run(400);
  return w;
}

test('a press on the box takes it; it follows the hand along the floor only and stops inside both edges', () => {
  const w = apart();
  const [x, y] = gripPoint(w);
  assert.equal(w.engine.pointerDown(x, y), 'box');
  w.engine.pointerMove(x + 300, y - 200);
  assert.ok(Math.abs(boxX(w) - (0.2 * AREA[0] + 300)) < 1, 'along the floor with the hand');
  assert.equal(w.brain.boxGeom().bottom, w.brain.segs().find(s => s.id === 'floorL').y, 'still on the floor');
  w.engine.pointerMove(-5000, y);
  assert.ok(w.brain.boxGeom().x0 >= 0, 'not past the left edge');
  w.engine.pointerMove(9000, y);
  assert.ok(w.brain.boxGeom().x1 <= AREA[0], 'not past the right edge');
  assert.equal(w.engine.pointerUp(), 'box', 'a drop is a scene moment');
});

test('while the box is in the hand the snapshot keeps where it was put down; the drop writes the new place', () => {
  const w = apart();
  const [x, y] = gripPoint(w);
  w.engine.pointerDown(x, y);
  w.engine.pointerMove(x + 240, y);
  assert.equal(w.engine.snapshot().box.x, 0.2, 'the place in the hand is not saved');
  w.engine.pointerUp();
  assert.ok(w.engine.snapshot().box.x > 0.3, 'the drop is');
});

test('a cancelled drag puts the box back, and what the box passed over is still there', () => {
  const w = world();
  w.engine.restoreScene(saved({ pose: { hub: 'FS', facing: 'left', x: 0.8 }, ball: { x: 0.45, h: 0, ceil: false }, paper: null, box: { x: 0.2 } }));
  w.run(400);
  const ballAt = w.engine.snapshot().ball.x;
  const [x, y] = gripPoint(w);
  w.engine.pointerDown(x, y);
  w.engine.pointerMove(x + (0.45 - 0.2) * AREA[0], y);   // right over the ball
  w.engine.pointerCancel();
  assert.equal(w.engine.snapshot().box.x, 0.2);
  assert.equal(w.engine.snapshot().ball?.x, ballAt, 'the ball the box passed over is where it was');
});

test('the box cannot be taken while he is on it, or while its new place would not be kept', () => {
  const w = apart();
  w.engine.give('box');   // he jumps up onto it
  w.run(12000);
  assert.equal(w.brain.info().seg, 'box');
  assert.equal(w.engine.boxGrip(), null, 'he is on it');
  const off = apart({ kept: false });
  assert.equal(off.engine.boxGrip(), null, 'the scene is not read: it stays put');
  const old = apart({ store: [] });
  assert.equal(old.engine.boxGrip(), null, 'an older Host that does not store it');
  assert.equal(old.engine.snapshot().box, undefined, 'and nothing about it is sent');
});

test('the Host stops storing the box while it is in the hand: it goes back where it was kept', () => {
  const w = apart();
  const [x, y] = gripPoint(w);
  w.engine.pointerDown(x, y);
  w.engine.pointerMove(x + 300, y);
  w.engine.setSceneFields([]);
  assert.ok(Math.abs(boxX(w) - 0.2 * AREA[0]) < 1);
  assert.equal(w.engine.pointerUp(), null, 'the late release is nothing');
});

test('the grip is the whole box while it fits the room he leaves in the 14% budget; a big cat on a small screen gets a band, and none under 12 px', () => {
  const w = apart();
  const g = w.engine.boxGrip(), b = w.brain.boxGeom();
  assert.ok(g.width >= Math.floor(b.w) && g.height >= Math.floor(b.h), 'the whole box');
  const big = world({ stand: 250 });
  big.engine.layout(1280, 720, 250);
  big.engine.restoreScene(saved({ pose: { hub: 'FS', facing: 'left', x: 0.8 }, ball: null, paper: null, box: { x: 0.2 } }));
  big.run(400);
  for (let i = 0; i < 200; i++) {
    big.run(50);
    const share = big.engine.hitRects().reduce((a, r) => a + r.width * r.height, 0) / (1280 * 720);
    assert.ok(share <= 0.15, `the click region stays inside the Host's 15% (${(share * 100).toFixed(1)}%)`);
  }
  const band = big.engine.boxGrip();
  assert.ok(band === null || band.height >= 12);
});

test('a smaller work area puts the box back inside the edges; a resize keeps it at its share of the floor', () => {
  const w = apart();
  w.engine.layout(900, 700);
  const b = w.brain.boxGeom();
  assert.ok(b.x0 >= 0 && b.x1 <= 900);
  assert.ok(Math.abs(w.engine.snapshot().box.x - 0.2) < 0.02);
});
