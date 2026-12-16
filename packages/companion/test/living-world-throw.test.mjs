// The paper ball in your hand (Landy 12-15: 「原来的纸团是允许让我丢的，我可以比如丢到天花板上，猫猫去拿」): a press on it
// takes it, it follows your hand, let go it flies on with your hand's speed, bounces and rolls out, and he goes after it.
// Set against the top edge slowly it sticks there, and he fetches it: up the wall, along under the top edge, knocks it
// down and goes after it on the floor.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { saved, until, world } from './living-world-fixture.mjs';

function withBall(x = 0.6, pose = { hub: 'FS', facing: 'right', x: 0.3 }, seed = 7) {
  const w = world({ seed });
  w.engine.restoreScene(saved({ pose, ball: { x, h: 0, ceil: false }, paper: null }));
  w.engine.setBehaviorEnabled(false);   // nothing of his own in the way: what he does is the ball's doing
  w.run(1500);
  return w;
}
const floorY = w => w.brain.segs().find(s => s.id === 'floorL').y;
const ballAt = w => { const r = w.brain.ballRect(); return [r.x + r.w / 2, r.y + r.h / 2]; };
/** a hand's gesture: press on the ball, move through points (one frame apart), let go */
function gesture(w, points) {
  const [x0, y0] = ballAt(w);
  assert.equal(w.engine.pointerDown(x0, y0), 'ball', 'the press takes the ball');
  for (const [x, y] of points) { w.run(16); w.engine.pointerMove(x, y); }
  return w.engine.pointerUp();
}

test('a press on the ball takes it; it follows the hand; thrown, it flies, comes down, rolls out, and he goes after it', () => {
  const w = withBall();
  const [x0, y0] = ballAt(w);
  assert.ok(w.engine.hitRects().some(r => x0 >= r.x && x0 <= r.x + r.width && y0 >= r.y && y0 <= r.y + r.height), 'it is in the click region');
  w.engine.pointerDown(x0, y0);
  w.run(16); w.engine.pointerMove(x0 + 40, y0 - 200);
  assert.equal(w.brain.info().ball.held, true);
  assert.ok(w.brain.info().ball.h > 150, 'up in the hand');
  // a throw up and to the right
  for (let i = 1; i <= 4; i++) { w.run(16); w.engine.pointerMove(x0 + 40 + 30 * i, y0 - 200 - 25 * i); }
  assert.equal(w.engine.pointerUp(), 'ball');
  const t = w.brain.motion().throws.at(-1);
  assert.ok(t.vx > 0 && t.vh > 0 && !t.ceil, `thrown up and away (${JSON.stringify(t)})`);
  let peak = 0;
  assert.ok(until(w, 6000, i => { peak = Math.max(peak, i.ball.h); return !i.ball.air && !i.ball.v; }), 'it comes down and rolls out');
  assert.ok(peak > w.brain.info().ball.h + 100, 'it flew');
  assert.ok(until(w, 15000, i => i.clip === 'ball-pounce'), 'he goes after it');
  const p = w.brain.motion().pounces.at(-1);
  assert.ok(Math.abs(p.pawAt - p.want) < 0.2 * w.brain.S.size, 'his paw comes down on it');
});

test('a throw into the screen\'s side or the top edge bounces off it; the ball never leaves the work area', () => {
  const w = withBall(0.8);
  const [x0, y0] = ballAt(w);
  gesture(w, [[x0 + 60, y0 - 120], [x0 + 140, y0 - 260], [x0 + 220, y0 - 420], [x0 + 300, y0 - 600]]);
  let maxH = 0, maxX = 0;
  const top = w.brain.segs().find(s => s.id === 'top').y;
  until(w, 6000, i => { maxH = Math.max(maxH, i.ball.h); maxX = Math.max(maxX, i.ball.x); return !i.ball.air && !i.ball.v; });
  const r = w.brain.ballRect();
  assert.ok(maxX <= 1440, `inside the right edge (${maxX})`);
  assert.ok(floorY(w) - maxH - 2 * (r.w / 2 - 6) >= top - 1, 'never over the top edge');
  assert.equal(w.brain.info().ball.ceil, false, 'a fast one bounces off the top, it does not stick');
});

test('set slowly against the top edge it sticks; he climbs up, knocks it down and goes after it on the floor', () => {
  const w = withBall(0.55, { hub: 'FS', facing: 'right', x: 0.35 });
  const top = w.brain.segs().find(s => s.id === 'top').y;
  const [x0, y0] = ballAt(w);
  // carried up to the top edge and let go there, still
  const steps = 20, path = [];
  for (let i = 1; i <= steps; i++) path.push([x0, y0 + (top + 12 - y0) * i / steps]);
  for (let i = 0; i < 8; i++) path.push([x0, top + 12]);
  gesture(w, path);
  assert.equal(w.brain.info().ball.ceil, true, 'it sticks up there');
  assert.equal(w.engine.snapshot().ball.ceil, true, 'and the scene says so');
  assert.ok(until(w, 30000, i => !!i.wall), 'he sets off up the wall');
  assert.ok(until(w, 60000, i => !i.ball.ceil), 'he knocks it loose');
  assert.ok(until(w, 30000, i => i.clip === 'ball-pounce'), 'and goes after it on the floor');
  const f = w.brain.motion().fetches.at(-1);
  assert.ok(f, 'a fetch');
  assert.ok(Math.abs(w.brain.motion().pounces.at(-1).want - w.brain.motion().pounces.at(-1).pawAt) < 0.25 * w.brain.S.size);
});

test('kept: a ball up top comes back up top (and he fetches it); one saved in the air comes back falling', () => {
  const w = world();
  w.engine.restoreScene(saved({ pose: { hub: 'FS', facing: 'right', x: 0.3 }, ball: { x: 0.5, h: 1, ceil: true }, paper: null }));
  w.run(200);
  assert.equal(w.brain.info().ball.ceil, true);
  assert.ok(until(w, 90000, i => !i.ball.ceil), 'he fetches it');
  const v = world();
  v.engine.restoreScene(saved({ pose: { hub: 'FS', facing: 'right', x: 0.3 }, ball: { x: 0.6, h: 0.5, ceil: false }, paper: null }));
  v.run(50);
  assert.equal(v.brain.info().ball.air, true, 'in the air');
  assert.ok(until(v, 5000, i => !i.ball.air && i.ball.h === 0), 'it falls to the floor');
});

test('the gesture cancelled with the ball in the hand: it drops from where it was, and he does not take it as a throw', () => {
  const w = withBall();
  const [x0, y0] = ballAt(w);
  w.engine.pointerDown(x0, y0);
  for (let i = 1; i <= 5; i++) { w.run(16); w.engine.pointerMove(x0 + 50 * i, y0 - 40 * i); }
  w.engine.pointerCancel();
  assert.equal(w.brain.info().ball.held, false);
  const t = w.brain.motion().throws.at(-1);
  assert.equal(t.cancelled, true);
  assert.deepEqual([t.vx, t.vh], [0, 0], 'no speed from a hand that is gone');
  assert.ok(until(w, 5000, i => !i.ball.air), 'it drops');
  w.run(4000);
  assert.equal(w.brain.motion().pounces.length, 0, 'no chase');
});

test('taken from under his paw mid-play: his play ends, the ball is yours', () => {
  const w = withBall(0.45);
  w.engine.give('ball');   // a new one rolls in; the old one fades
  assert.ok(until(w, 15000, i => i.clip === 'ball-pounce'));
  assert.ok(until(w, 3000, i => i.play === 'ball:pounce' && i.i >= 30));
  const [x, y] = ballAt(w);
  assert.equal(w.engine.pointerDown(x, y), 'ball');
  w.run(16);
  w.engine.pointerMove(x + 5, y - 60);
  w.engine.pointerUp();
  assert.ok(until(w, 6000, i => i.play === null || i.play.startsWith('ball:')), 'his old play is over');
});

// held still by the system's reduced motion (Terra #339 r4): what your hand does meanwhile has a still result at once
function still(onAtStart = true) {
  const flag = { on: onAtStart };
  const w = world({ seed: 7, reducedMotion: () => flag.on });
  w.engine.restoreScene(saved({ pose: { hub: 'FS', facing: 'right', x: 0.3 }, ball: { x: 0.6, h: 0, ceil: false }, paper: null }));
  w.run(1500);
  return Object.assign(w, { flag });
}
const resting = (w, W = 1440) => { const b = w.brain.info().ball; return !b.air && !b.v && b.x > 0 && b.x < W; };

test('held still: a ball let go high up is down on the floor at once; set slowly against the top edge it still sticks there', () => {
  const w = still();
  const [x0, y0] = ballAt(w);
  gesture(w, [[x0 + 30, y0 - 120], [x0 + 60, y0 - 250]]);
  w.run(16);
  assert.ok(resting(w), `at rest (${JSON.stringify(w.brain.info().ball)})`);
  assert.equal(w.brain.info().ball.h, 0, 'on the floor, not hanging in the air');
  const top = w.brain.segs().find(s => s.id === 'top').y, [x1, y1] = ballAt(w), path = [];
  for (let i = 1; i <= 20; i++) path.push([x1, y1 + (top + 12 - y1) * i / 20]);
  for (let i = 0; i < 8; i++) path.push([x1, top + 12]);
  gesture(w, path);
  w.run(500);
  assert.equal(w.brain.info().ball.ceil, true, 'up top it sticks, still');
});

test('held still: a ball or a sheet given is simply there, on screen and at rest; motion back, he studies the sheet', () => {
  const w = still();
  w.engine.give('ball');
  w.run(16);
  assert.ok(resting(w), `the ball lies on screen, still (${JSON.stringify(w.brain.info().ball)})`);
  assert.equal(w.engine.give('draft'), true);
  w.run(16);
  assert.ok(w.brain.info().sheet, 'the sheet lies there');
  w.flag.on = false;
  assert.ok(until(w, 15000, i => i.clip === 'fs-draft'), 'motion back: he studies it');
});

test('the ball in your hand when reduced motion comes on, let go after: down at once, still', () => {
  const w = still(false);
  const [x0, y0] = ballAt(w);
  assert.equal(w.engine.pointerDown(x0, y0), 'ball');
  w.run(16); w.engine.pointerMove(x0 + 20, y0 - 200);
  w.flag.on = true;
  w.run(100);
  for (let i = 1; i <= 3; i++) { w.run(16); w.engine.pointerMove(x0 + 20 + 40 * i, y0 - 200 - 20 * i); }
  w.engine.pointerUp();
  w.run(16);
  assert.ok(resting(w) && w.brain.info().ball.h === 0, `down on the floor (${JSON.stringify(w.brain.info().ball)})`);
});

// held still with the box out (Terra #339 r5): a ball comes to rest beside it, never in it, as it would have bounced off
function stillByBox(on = true) {
  const flag = { on };
  const w = world({ seed: 7, reducedMotion: () => flag.on });
  w.engine.restoreScene(saved({ pose: { hub: 'FS', facing: 'left', x: 0.85 }, ball: { x: 0.25, h: 0, ceil: false }, paper: null, box: { x: 0.5 } }));
  w.run(1500);
  return Object.assign(w, { flag });
}
const clearOfBox = w => {
  const g = w.brain.boxGeom(), b = w.brain.info().ball, r = w.brain.ballRect().w / 2 - 6;
  return b.x + r <= g.x0 + 0.5 || b.x - r >= g.x1 - 0.5;
};

test('held still: a ball let go over the box lies beside it, not in it, and is saved there', () => {
  const w = stillByBox();
  const g = w.brain.boxGeom(), [x0, y0] = ballAt(w), cx = (g.x0 + g.x1) / 2, path = [];
  for (let i = 1; i <= 12; i++) path.push([x0 + (cx - x0) * i / 12, y0 - 240 * i / 12]);
  for (let i = 0; i < 8; i++) path.push([cx, y0 - 240]);
  gesture(w, path);
  w.run(16);
  assert.equal(w.brain.info().ball.h, 0);
  assert.ok(clearOfBox(w), `beside the box (${JSON.stringify(w.brain.info().ball)} / box ${g.x0}..${g.x1})`);
  const sn = w.engine.snapshot();
  assert.notEqual(sn.ball.x, sn.box.x, 'the scene does not put the ball in the box');
});

test('reduced motion switched on while the ball rolls at the box: it stops at the box\'s near side, not through it', () => {
  const w = stillByBox(false), g = w.brain.boxGeom(), B = w.brain.ballState();
  Object.assign(B, { x: g.x0 - 3 * (g.x1 - g.x0), v: 900, a: 300, dir: 1 });   // rolling right, far enough to pass the box
  w.flag.on = true;
  w.run(16);
  const b = w.brain.info().ball;
  assert.ok(clearOfBox(w) && b.x < g.x0, `stopped against its left side (${b.x} / box ${g.x0}..${g.x1})`);
});

// a sheet given where it cannot be laid (Terra #339 r5: his own run, the box dragged up to him, then reopened held still):
// refused, and his sheet stays where it was
test('a sheet given with the box on both sides of him: refused, and the sheet he had is still there and still saved', () => {
  let refused = 0;
  for (const facing of ['right', 'left']) for (const on of [true, false]) {
    const w = world({ seed: 7, reducedMotion: () => on });
    w.engine.restoreScene(saved({ pose: { hub: 'FS', facing, x: 0.4809 }, ball: null, paper: { x: 0.3254, side: 1, key: 'here' }, box: { x: 0.4806 } }));
    w.run(1500);
    const before = w.engine.snapshot().paper;
    const given = w.engine.give('draft');
    w.run(on ? 16 : 600);
    if (given) continue;
    refused++;
    assert.deepEqual(w.engine.snapshot().paper, before, `${facing}, ${on ? 'held still' : 'moving'}: his sheet is untouched`);
  }
  assert.ok(refused >= 1, 'refused at least once (the box is in the way)');
});
