// 逗宪宪 (F336, Landy 12-08 「唤出 纸片也好 飞机也好 纸团也好 纸箱也好 和你互动」): what the companion menu gives him.
// Each gift starts his own play with it from whatever he is doing. The paper plane's catch is 小星星's 12-15 rule: from the
// pounce's plant frame the paw tip is down; the first time it lies on the plane the plane stops where it is (never pulled
// to the paw); at pinLandingFrame it is caught, crumpled; one that slid on past the paw by then is a miss, and he goes
// after it once more.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GIFTS } from '../src/living-world/engine.mjs';
import { saved, until, world } from './living-world-fixture.mjs';

const C = () => world().brain.C;
function sitting(x = 0.3, facing = 'right', options) {
  const w = world(options);
  w.brain.S.planeHigh = options && options.planeHigh != null ? options.planeHigh : 0;   // the low pass, unless a test asks for the high one
  w.engine.restoreScene(saved({ pose: { hub: 'FS', facing, x }, ball: null, paper: null }));
  w.run(1500);
  return w;
}

test('the menu offers the four toys of 12-08, and an unknown one is refused', () => {
  assert.deepEqual([...GIFTS].sort(), ['ball', 'box', 'draft', 'plane']);
  const w = sitting();
  assert.equal(w.engine.give('mouse'), false);
});

test('纸团: it rolls in from the far side and stops in front of him; he gets up, crouches and pounces on it', () => {
  const w = sitting(0.3);
  assert.equal(w.engine.give('ball'), true);
  const before = w.brain.motion().pounces.length;
  assert.ok(until(w, 20000, () => w.brain.motion().pounces.length > before), 'he pounced');
  const p = w.brain.motion().pounces.at(-1), ball = w.brain.info().ball;
  assert.ok(Math.abs(p.pawAt - p.want) < 2, 'his paw came down where he aimed');
  assert.ok(Math.abs(p.want - ball.x) < 0.25 * w.brain.S.size, 'on the ball');
});

test('纸团 rolls in: it starts past the screen\'s edge and is seen rolling across the floor before it stops', () => {
  const w = sitting(0.3);
  w.engine.give('ball');
  const W = w.engine.view.W, seen = [];
  until(w, 4000, i => { seen.push(i.ball); return i.ball && !i.ball.v; });
  const rolling = seen.filter(b => b && b.v > 0 && b.x < W);
  assert.ok(rolling.length >= 20, `rolling on screen for a while (${rolling.length} frames)`);
  assert.ok(seen.at(-1).x < W * 0.75, 'and it stops in front of him, not at the edge');
});

test('草稿纸: his sheet is laid beside him and he studies it', () => {
  const w = sitting(0.4);
  const before = w.brain.motion().drafts.length;
  assert.equal(w.engine.give('draft'), true);
  assert.ok(until(w, 15000, i => i.draft), 'he pulls it in and studies it');
  assert.ok(w.brain.motion().drafts.length > before);
  assert.ok(w.engine.snapshot().paper, 'the sheet is in the scene');
});

test('草稿纸 given while he studies his sheet: he goes on studying it, the sheet stays where it lies', () => {
  const w = sitting(0.4);
  w.engine.give('draft');
  assert.ok(until(w, 15000, i => i.draft && i.clip === 'fs-draft'));
  w.run(1200);
  const at = w.brain.info().paper, drafts = w.brain.motion().drafts.length;
  assert.equal(w.engine.give('draft'), true);
  w.run(600);
  assert.equal(w.brain.info().clip, 'fs-draft', 'still studying');
  assert.equal(w.brain.info().paper, at, 'the sheet did not move');
  assert.equal(w.brain.motion().drafts.length, drafts, 'the same study, not a new one');
});

test('纸箱: it fades in beside him and he jumps up onto it; a ball given then has him jump down for it', () => {
  const w = sitting(0.5);
  assert.equal(w.engine.give('box'), true);
  assert.ok(until(w, 15000, i => i.seg === 'box' && i.settled), 'up on his box');
  assert.ok(w.engine.snapshot().box, 'the box is in the scene (a Host that stores it)');
  const before = w.brain.motion().pounces.length;
  w.engine.give('ball');
  assert.ok(until(w, 25000, () => w.brain.motion().pounces.length > before), 'down on the floor and after the ball');
  assert.equal(w.brain.info().seg, 'floorL');
});

test('纸飞机: from the edge behind him, over his head, gliding down in front of him; he leaps while it is still in the air and his paws bring it down as it touches down', () => {
  // Landy 12-15: 「纸飞机在天上的时候，猫就会扑」 (it used to land first; he stood and watched, then pounced as at the ball)
  let air = 0, caught = 0;
  for (const seed of [7, 8, 9, 10, 11, 12]) {
    const w = sitting(0.3, 'right', { seed });
    const top = w.brain.catRect().y, floor = w.brain.segs().find(s => s.id === 'floorL').y;
    assert.equal(w.engine.give('plane'), true);
    const Q = w.brain.planeState(), touchdown = Q.fly.end[0];
    assert.equal(Q.nd, 1, 'nose the way he faces');
    assert.ok(Q.x < 0, 'it comes in from the screen\'s edge behind him');
    let lowestOverHim = Infinity, leapH = null;
    until(w, 6000, i => {
      const q = w.brain.planeState(), r = w.brain.catRect();
      if (q.phase === 'fly' && q.x > r.x && q.x < r.x + r.w) lowestOverHim = Math.min(lowestOverHim, floor - q.h);
      if (leapH == null && i.clip === 'ball-pounce') leapH = q.phase === 'fly' ? q.h : 0;
      return q.phase === 'caught' || w.brain.motion().catches.length > 0;
    });
    assert.ok(lowestOverHim < top, 'it passes over the top of his frame');
    const c = w.brain.motion().catches[0];
    assert.ok(c, `seed ${seed}: he went for it before it came to rest`);
    if (c.air && c.result === 'caught') {
      air++;
      assert.ok(leapH > 0.1 * w.brain.S.size, `seed ${seed}: he left the floor while it was still up (${Math.round(leapH)} px)`);
      assert.ok(c.fromTail > 0.35 && c.fromTail < 0.7, `seed ${seed}: his paw on its middle (${c.fromTail} of its length from the tail)`);
      // never pulled to the paw: it stops where its own glide had it
      const x = w.brain.planeState().x;
      assert.ok((x - touchdown) * Q.nd > -0.05 * w.brain.S.size && (x - Q.rest) * Q.nd < 1, `seed ${seed}: pinned on its own path (${Math.round(x)}, touchdown ${Math.round(touchdown)}, rest ${Math.round(Q.rest)})`);
    }
    if (until(w, 20000, () => w.brain.planeState().phase === 'caught')) caught++;
  }
  assert.ok(air >= 4, `mostly caught in the air (${air} of 6)`);
  assert.equal(caught, 6, 'and every one caught in the end');
});

test('纸飞机, the high pass: it comes at him at the height of his paws; he faces it, crouches and springs up to clap it out of the air, then pins it', t => {
  // 奶盖's leap-catch (12-15): paws together on it at clapFrame, down and pinned at pinLandingFrame
  if (!C()['leap-catch']) return t.skip('this skin has no leap-catch');
  let high = 0, caught = 0, runs = 0;
  for (const seed of [7, 8, 9, 10, 11, 12]) for (const facing of ['right', 'left']) {
    runs++;
    const w = sitting(0.5, facing, { seed, planeHigh: 1 });
    assert.equal(w.engine.give('plane'), true);
    const Q = w.brain.planeState(), nd = Q.nd;
    assert.ok(Q.fly && Q.fly.high, 'a high pass');
    assert.equal(-nd, w.brain.info().facing, 'it comes at him from in front');
    let leap = null, held = 0, heldOff = 0;
    until(w, 9000, i => {
      const q = w.brain.planeState();
      if (i.clip === 'leap-catch' && !leap) leap = { facing: i.facing, at: q.x, h: q.h };
      if (q.phase === 'held') { held++; const r = w.brain.catRect(); heldOff = Math.max(heldOff, Math.max(r.x - q.x, q.x - (r.x + r.w), 0)); }
      return w.brain.motion().catches.length > 0;
    });
    assert.ok(leap, `seed ${seed} ${facing}: he leapt`);
    assert.equal(leap.facing, -nd, 'facing it as he springs');
    assert.ok(leap.h > 0.5 * w.brain.S.size, `seed ${seed} ${facing}: it is still high in the air as he springs (${Math.round(leap.h)} px)`);
    const c = w.brain.motion().catches[0];
    assert.ok(c && c.high && c.air, 'the leap is what decided it');
    if (c.result === 'caught') {
      high++;
      assert.ok(held > 0, 'it was in his paws on the way down');
      assert.ok(heldOff < 0.3 * w.brain.S.size, `seed ${seed} ${facing}: in his paws, never off away from him (${Math.round(heldOff)} px)`);
      const q = w.brain.planeState();
      assert.equal(q.phase, 'caught');
      assert.equal(q.h, 0);
      assert.equal(q.nd, -w.brain.info().facing, 'still nose to him: never turned round in his paws');
    }
    if (until(w, 25000, () => w.brain.planeState().phase === 'caught')) caught++;
  }
  assert.ok(high >= runs - 4, `mostly clapped out of the air (${high} of ${runs})`);
  assert.equal(caught, runs, 'and every one caught in the end (a miss: after it on the floor)');
});

test('纸飞机, the high pass from behind him (no room in front): he turns round to it before he crouches', t => {
  if (!C()['leap-catch']) return t.skip('this skin has no leap-catch');
  // near the screen's edge he faces: too little room in front for it to come at him, room enough for it to land there
  let w = null;
  for (let x = 0.6; x < 0.97 && !w; x += 0.01) {
    const v = sitting(x, 'right', { planeHigh: 1 });
    v.engine.give('plane');
    const q = v.brain.planeState();
    if (q.fly && q.fly.high && q.nd === 1) w = v;
  }
  assert.ok(w, 'somewhere near the edge it comes from behind him');
  assert.ok(until(w, 9000, i => i.clip === 'leap-catch'), 'he leaps');
  assert.equal(w.brain.info().facing, -1, 'turned round to it');
  assert.ok(until(w, 25000, () => w.brain.planeState().phase === 'caught'));
});

test('纸飞机 that slid on past the paw before it came down: a miss, and he goes after it once more', () => {
  const w = sitting(0.25, 'right');
  w.engine.give('plane');
  const pounce = C()['ball-pounce'];
  assert.ok(until(w, 20000, i => i.clip === 'ball-pounce' && i.i >= pounce.takeoffFrame), 'he leaps');
  Object.assign(w.brain.planeState(), { phase: 'slide', v: 6 * w.brain.S.size, a: 1 * w.brain.S.size });   // a gust takes it on
  assert.ok(until(w, 4000, () => w.brain.motion().catches.length > 0));
  assert.equal(w.brain.motion().catches.at(-1).result, 'missed');
  assert.notEqual(w.brain.planeState().phase, 'caught', 'a miss leaves it whole');
  assert.ok(until(w, 25000, () => w.brain.planeState().phase === 'caught'), 'the second try');
  assert.deepEqual(w.brain.motion().catches.map(x => x.result), ['missed', 'caught']);
});

test('a plane thrown while he walks or climbs flies at once; he goes after it once he is free', () => {
  const w = sitting(0.7, 'left');
  w.brain.wallTrip(1);
  assert.ok(until(w, 6000, i => !!i.wall), 'on the wall');
  assert.equal(w.engine.give('plane'), true);
  assert.equal(w.brain.planeState().phase, 'fly');
  assert.ok(until(w, 60000, () => w.brain.planeState().phase === 'caught'), 'down from the wall and after it');
});

test('a second plane: the first fades away where it lay, the new one flies in', () => {
  const w = sitting(0.3);
  w.engine.give('plane');
  until(w, 20000, () => w.brain.planeState().phase === 'caught');
  const first = w.brain.planeState();
  w.engine.give('plane');
  assert.notEqual(w.brain.planeState(), first);
  assert.ok(w.brain.renderKey().split(',pl,').length === 3, 'both drawn while the first fades');
  w.run(1000);
  assert.ok(w.brain.renderKey().split(',pl,').length === 2, 'then only the new one');
});

test('the plane is not part of the kept scene (the Host has no field for it): the snapshot keeps its seven fields', () => {
  const w = sitting(0.3);
  const keys = Object.keys(w.engine.snapshot()).sort();
  w.engine.give('plane');
  until(w, 20000, () => w.brain.planeState().phase === 'caught');
  assert.deepEqual(Object.keys(w.engine.snapshot()).sort(), keys);
  assert.doesNotMatch(JSON.stringify(w.engine.snapshot()), /plane/);
});

test('autonomous activity off: he starts nothing by himself, yet still takes what you give him', () => {
  const w = sitting(0.3);
  w.engine.setBehaviorEnabled(false);
  w.engine.give('plane');
  assert.ok(until(w, 20000, () => w.brain.planeState().phase === 'caught'));
  w.engine.give('ball');
  const before = w.brain.motion().pounces.length;
  assert.ok(until(w, 20000, () => w.brain.motion().pounces.length > before));
});

test('reduced motion: the plane is simply there, at rest in front of him, with no flight', () => {
  const w = world({ reducedMotion: () => true });
  w.engine.restoreScene(saved({ pose: { hub: 'FS', facing: 'right', x: 0.3 }, ball: null, paper: null }));
  w.run(800);
  assert.equal(w.engine.give('plane'), true);
  const q = w.brain.planeState();
  assert.equal(q.phase, 'rest');
  assert.equal(q.h, 0);
  assert.ok(q.x > w.brain.info().fx, 'in front of him');
});

test('his own sheet and his own ball never lie on each other: a stint with a sheet to study has no ball', () => {
  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]) {
    const w = world({ seed });
    w.engine.restoreScene(saved({ pose: { hub: 'FS', facing: 'right', x: 0.5 }, ball: null, paper: null }));
    for (let t = 0; t < 180000; t += 250) {
      w.run(250);
      const { ball, sheet } = w.brain.info();
      if (!ball || !sheet || ball.v) continue;
      const r = 30 * w.brain.V.k;
      assert.ok(ball.x + r <= sheet[0] || ball.x - r >= sheet[1], `seed ${seed} at ${w.now()}: the ball at ${ball.x} lies on the sheet ${sheet}`);
    }
  }
});

test('a toy right under him (or closer than one pounce): he steps past it, turns round and pounces, never turning on the spot for ever', () => {
  for (const kind of ['ball', 'plane']) {
    for (const facing of ['right', 'left']) {
      const w = sitting(0.5, facing);
      const x = w.brain.info().fx;
      w.engine.give(kind);
      // the toy is put down right where he sits
      if (kind === 'ball') Object.assign(w.brain.ballState(), { x, v: 0 });
      else Object.assign(w.brain.planeState(), { phase: 'rest', x, h: 0, v: 0, fly: null, rest: x });
      let flips = 0, side = w.brain.info().facing;
      const ok = until(w, 20000, i => {
        if (i.facing !== side) { flips++; side = i.facing; }
        return w.brain.motion().pounces.length > 0;
      });
      assert.ok(ok, `${kind} ${facing}: he gets to it (${flips} turns)`);
      assert.ok(flips <= 2, `${kind} ${facing}: ${flips} turns`);
      const p = w.brain.motion().pounces.at(-1);
      assert.ok(Math.abs(p.pawAt - p.want) < 0.2 * w.brain.S.size, `${kind} ${facing}: his paw comes down on it (${p.pawAt} for ${p.want})`);
    }
  }
});

test('纸飞机, the high pass: resized while it is in his paws mid-leap, it stays in his paws and comes down with him', t => {
  if (!C()['leap-catch']) return t.skip('this skin has no leap-catch');
  let checked = 0;
  for (const seed of [7, 8, 9, 10]) {
    const w = sitting(0.5, 'right', { seed, planeHigh: 1 });
    w.engine.give('plane');
    if (!until(w, 9000, () => w.brain.planeState().phase === 'held')) continue;   // a miss: nothing in his paws to keep
    checked++;
    w.engine.layout(1000, 700);
    const q = w.brain.planeState(), r = w.brain.catRect();
    assert.equal(q.phase, 'held', `seed ${seed}: still in his paws (Terra #339: it was put on the floor while he went on leaping)`);
    assert.ok(q.h > 0.3 * w.brain.S.size, `seed ${seed}: still up with his paws (${Math.round(q.h)} px)`);
    assert.ok(q.x > r.x - 0.3 * w.brain.S.size && q.x < r.x + r.w + 0.3 * w.brain.S.size, `seed ${seed}: by him on the new floor`);
    assert.ok(until(w, 3000, () => w.brain.motion().catches.length > 0));
    assert.equal(w.brain.motion().catches[0].result, 'caught');
    assert.equal(w.brain.planeState().h, 0, 'pinned on the floor');
  }
  assert.ok(checked >= 2, `held in enough runs to tell (${checked})`);
});

test('reduced motion switched on and off mid-play: the plane in his paws and a ball in the air come to rest; then he goes on', t => {
  if (!C()['leap-catch']) return t.skip('this skin has no leap-catch');
  let still = false, checked = 0;
  for (const seed of [7, 8, 9]) {
    const w = world({ seed, reducedMotion: () => still });
    w.brain.S.planeHigh = 1;
    w.engine.restoreScene(saved({ pose: { hub: 'FS', facing: 'right', x: 0.5 }, ball: null, paper: null }));
    w.run(1500);
    w.engine.give('plane');
    if (!until(w, 9000, () => w.brain.planeState().phase === 'held')) continue;
    checked++;
    still = true;
    w.run(500);
    const q = w.brain.planeState();
    assert.deepEqual([q.phase, q.h], ['caught', 0], `seed ${seed}: down where his paws had it, not left up in the air (Terra #339)`);
    still = false;
    const at = w.brain.info().clip, moved = until(w, 8000, i => i.clip !== at);
    assert.ok(moved, `seed ${seed}: motion back, he is not held on ${at} for ever`);
  }
  assert.ok(checked >= 1, 'held at least once');
  const w = world({ seed: 7, reducedMotion: () => still });
  w.engine.restoreScene(saved({ pose: { hub: 'FS', facing: 'right', x: 0.3 }, ball: { x: 0.6, h: 0.5, ceil: false }, paper: null }));
  w.run(16);
  still = true;
  w.run(500);
  const b = w.engine.snapshot().ball;
  assert.equal(b.h, 0, 'a ball in the air is down on the floor');
  still = false;
  w.run(3000);
  assert.equal(w.engine.snapshot().ball.h, 0);
});
