// The director's scene, size and hand on the desktop: what the Host keeps (the card's field shapes, so either restores
// the other's), when a moment is reported, his size and click region, and what a press on him means.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_STAND_PX, HIT_SHARE_BUDGET } from '../src/living-world/engine.mjs';
import { createEngineClock } from '../src/living-world/world.mjs';
import { AREA, saved, until, world } from './living-world-fixture.mjs';
import { body, flush } from './living-world-mount-fixture.mjs';

const FIELDS = ['schemaVersion', 'pose', 'ball', 'paper', 'hat', 'activity', 'lastSolo'];

test('a snapshot holds the card\'s seven fields as plain fractions and names, with no clock; box only while the Host stores it', () => {
  const w = world({ store: [] });
  w.engine.restoreScene(saved({ pose: { hub: 'SS', facing: 'left', x: 0.4 }, ball: { x: 0.7, h: 0, ceil: false }, paper: { x: 0.2, side: 1, key: 'here' } }));
  w.run(600);
  const snap = w.engine.snapshot();
  assert.deepEqual(Object.keys(snap).sort(), [...FIELDS].sort());
  assert.deepEqual(JSON.parse(JSON.stringify(snap)), snap, 'plain data');
  assert.deepEqual(snap.pose, { hub: 'SS', facing: 'left', x: 0.4 });
  assert.deepEqual(snap.ball, { x: 0.7, h: 0, ceil: false });
  assert.equal(snap.paper.x, 0.2);
  assert.deepEqual([snap.hat, snap.activity, snap.lastSolo], [{ askew: false }, { kind: null, frame: 0 }, null]);
  for (const value of [snap.pose.x, snap.ball.x, snap.paper.x]) assert.ok(value >= 0 && value <= 1);
  w.engine.give('box');
  assert.equal(w.engine.snapshot().box, undefined, 'an older Host: nothing about the box');
  w.engine.setSceneFields(['box']);
  assert.ok(w.engine.snapshot().box.x > 0);
});

test('restore: pose, ball, sheet and box come back where they were', () => {
  const w = world();
  const card = saved({ pose: { hub: 'LOAF', facing: 'left', x: 0.66 }, ball: { x: 0.2, h: 0, ceil: false }, paper: { x: 0.8 }, box: { x: 0.4 } });
  assert.equal(w.engine.restoreScene(card), true);
  w.run(400);
  const snap = w.engine.snapshot();
  assert.deepEqual(snap.pose, { hub: 'LOAF', facing: 'left', x: 0.66 });
  assert.equal(snap.ball.x, 0.2);
  const [x0, x1] = w.brain.info().sheet;   // the card's sheet centre: kept as its near edge and side, the same place
  assert.ok(Math.abs((x0 + x1) / 2 / AREA[0] - 0.8) < 0.002, `the sheet where it was (${(x0 + x1) / 2 / AREA[0]})`);
  assert.equal(snap.paper.side, 1);
  assert.equal(snap.box.x, 0.4);
  assert.deepEqual([snap.hat, snap.activity, snap.lastSolo], [{ askew: false }, { kind: null, frame: 0 }, null]);
});

// F336 Phase C (Terra #339): the beret askew and an unfinished groom stay until he takes them up himself; the card's
// frames are not the director's, so the groom is taken up from its clip's start and the saved frame is kept till then
test('restore: a card snapshot with its beret askew and a groom half-way keeps both until he takes them up', () => {
  const w = world();
  const card = saved({ pose: { hub: 'FS', facing: 'left', x: 0.66 }, ball: null, paper: { x: 0.8 },
    hat: { askew: true }, activity: { kind: 'groom', frame: 12 }, lastSolo: 'groom', box: { x: 0.4 } });
  assert.equal(w.engine.restoreScene(card), true);
  w.run(400);
  let snap = w.engine.snapshot();
  assert.equal(w.brain.info().clip, 'fs-hat', 'back with the beret tipped, dazed');
  assert.deepEqual([snap.hat, snap.activity, snap.lastSolo], [{ askew: true }, { kind: 'groom', frame: 12 }, 'groom']);
  assert.ok(until(w, 15000, i => i.clip === 'ss-groom'), 'the beret put right, he grooms');
  snap = w.engine.snapshot();
  assert.equal(snap.hat.askew, false);
  assert.equal(snap.activity.kind, 'groom');
  assert.ok(until(w, 15000, i => i.clip !== 'ss-groom'));
  assert.deepEqual([w.engine.snapshot().activity, w.engine.snapshot().lastSolo], [{ kind: null, frame: 0 }, 'groom'], 'done: nothing left over');
});

test('a foreign snapshot changes nothing', () => {
  const w = world();
  w.engine.restoreScene(saved({ pose: { hub: 'FS', facing: 'right', x: 0.3 }, ball: null, paper: null }));
  w.run(400);
  const before = w.engine.snapshot();
  for (const foreign of [null, 'scene', [], { schemaVersion: 2, pose: { x: 0.9 } }]) assert.equal(w.engine.restoreScene(foreign), false);
  w.run(16);
  assert.deepEqual(w.engine.snapshot().pose, before.pose);
});

test('each semantic moment reports the scene with the fields that moved; a still cat reports nothing', async () => {
  const b = await body([{ kind: 'scene', status: 'not_found' }]);
  assert.ok(b.reports()[0].dirty.includes('pose'), 'not_found starts and saves a new scene');
  b.emit({ kind: 'body-preferences', behaviorEnabled: false });
  // off, he may still change pose where he sits (a semantic moment): hold him on his hub frame, as a still cat
  for (let i = 0; i < 300; i++) { b.step(); if (b.brain.info().settled && b.brain.info().kind === 'hub') break; }
  b.brain.cat.holdMs = 1e9;
  b.step(60); await flush();
  const still = b.reports().length;
  b.step(200); await flush();
  assert.equal(b.reports().length, still, 'nothing semantic happened');
  b.emit({ kind: 'body-gift', gift: 'ball' });
  let ballReport;
  for (let i = 0; i < 2000 && !ballReport; i++) { b.step(); await flush(); ballReport = b.reports().slice(still).find(r => r.dirty.includes('ball')); }
  assert.ok(ballReport && ballReport.snapshot.ball, 'the ball came to rest and its place was reported');
  let poseReport;
  for (let i = 0; i < 2500 && !poseReport; i++) { b.step(); await flush(); poseReport = b.reports().slice(still).find(r => r.dirty.includes('pose')); }
  assert.ok(poseReport, 'he settled somewhere new after the chase');
});

test('the click region and the anchor are sent only when they change, and stay on screen and inside the budget', async () => {
  const b = await body([{ kind: 'scene', status: 'found', revision: 1, snapshot: saved({ ball: null, paper: null }) }]);
  b.emit({ kind: 'body-preferences', behaviorEnabled: false });
  for (let i = 0; i < 300; i++) { b.step(); if (b.brain.info().settled && b.brain.info().kind === 'hub') break; }
  const sentOf = kind => b.sent.filter(c => c.kind === kind);
  const hits = sentOf('body.hit').length, anchors = sentOf('body.anchor').length;
  const keys = new Set();
  // a still hub frame: nothing changes (an idle loop moves him, so hold him on the hub)
  b.brain.cat.holdMs = 1e9;
  for (let i = 0; i < 40; i++) { b.step(); keys.add(b.engine.renderKey()); }
  await flush();
  assert.equal(sentOf('body.hit').length, hits, 'a still cat: no new region');
  assert.equal(sentOf('body.anchor').length, anchors, 'and no new anchor');
  assert.equal(keys.size, 1, 'and nothing to repaint');
  for (const { rects } of sentOf('body.hit')) {
    assert.ok(rects.reduce((a, r) => a + r.width * r.height, 0) <= HIT_SHARE_BUDGET * AREA[0] * AREA[1] + 1);
    for (const r of rects) assert.ok(r.x >= 0 && r.y >= 0 && r.x + r.width <= AREA[0] && r.y + r.height <= AREA[1], JSON.stringify(r));
  }
});

test('a new work area keeps him and his things on screen at their share of the floor', () => {
  const w = world();
  w.engine.restoreScene(saved({ pose: { hub: 'FS', facing: 'left', x: 0.95 }, ball: { x: 0.98, h: 0, ceil: false }, paper: { x: 0.6 }, box: { x: 0.3 } }));
  w.run(400);
  w.engine.layout(800, 600);
  w.run(100);
  const r = w.brain.catRect();
  assert.ok(r.x >= 0 && r.x + r.w <= 800 + 1 && r.y + r.h <= 600, JSON.stringify(r));
  const snap = w.engine.snapshot();
  for (const value of [snap.pose.x, snap.ball.x, snap.paper.x, snap.box.x]) assert.ok(value > 0 && value < 1);
  const b = w.brain.boxGeom();
  assert.ok(b.x0 >= 0 && b.x1 <= 800);
});

test('his standing height follows layout: the default until named, kept when not named again, capped so his click region fits', () => {
  const w = world();
  assert.equal(w.brain.S.size, DEFAULT_STAND_PX);
  w.engine.layout(...AREA, 200);
  assert.equal(w.brain.S.size, 200);
  w.engine.layout(1280, 700);
  assert.equal(w.brain.S.size, 200, 'a new work area without a height keeps the one he has');
  w.engine.layout(1280, 720, 480);
  assert.ok(w.brain.S.size < 480, `on a small screen the biggest setting is capped (${Math.round(w.brain.S.size)} px)`);
  const largest = Math.max(...w.engine.WD.frames.map(([, , fw, fh]) => (fw / w.engine.WD.scale) * (fh / w.engine.WD.scale)));
  assert.ok(largest * w.brain.V.k ** 2 <= HIT_SHARE_BUDGET * 1280 * 720 + 1, 'his largest frame stays inside the budget');
  w.engine.layout(3008, 1660, 480);
  assert.equal(w.brain.S.size, 480, 'a screen big enough holds him at the named height');
});

test('the engine clock does not count the time the window was hidden', () => {
  let page = 5000;
  const clock = createEngineClock({ now: () => page });
  page += 100;
  clock.pause();
  page += 60000;
  assert.equal(clock.now(), 5100, 'stopped while hidden');
  clock.resume();
  page += 40;
  assert.equal(clock.now(), 5140, 'the minute away is taken out');
});

// ---- the hand
function still(x = 0.5) {
  const w = world();
  w.engine.restoreScene(saved({ pose: { hub: 'FS', facing: 'right', x }, ball: null, paper: null }));
  w.engine.setBehaviorEnabled(false);
  w.run(1200);
  return w;
}
const middle = w => { const r = w.engine.anchorRect(); return [r.x + r.width / 2, r.y + r.height * 0.6]; };

test('a quick click on him is a call (the companion menu)', () => {
  const w = still();
  const [x, y] = middle(w);
  assert.equal(w.engine.pointerDown(x, y), 'cat');
  w.run(80);
  assert.equal(w.engine.pointerUp(), 'click');
});

test('holding him is petting, and so is stroking him: neither is a call; he answers with a pet', () => {
  const w = still();
  const [x, y] = middle(w);
  w.engine.pointerDown(x, y);
  assert.ok(until(w, 1500, i => i.react === 'pet'), 'a long press: he leans into your hand');
  assert.equal(w.engine.pointerUp(), null);
  w.run(3000);
  const v = still();
  const [sx, sy] = middle(v);
  v.engine.pointerDown(sx, sy);
  for (let i = 0; i < 6; i++) { v.run(32); v.engine.pointerMove(sx + (i % 2 ? 30 : -30), sy); }
  assert.equal(v.engine.pointerUp(), null, 'a press that moves along him is a stroke');
});

test('a press on empty space is the desktop\'s: nothing of his', () => {
  const w = still();
  assert.equal(w.engine.pointerDown(5, 5), null);
  w.engine.pointerMove(400, 300);
  assert.equal(w.engine.pointerUp(), null);
});

test('he can be called whatever he is doing: walking, on the wall', () => {
  const w = world();
  w.engine.restoreScene(saved({ pose: { hub: 'FS', facing: 'right', x: 0.2 }, ball: null, paper: null }));
  w.run(600);
  w.brain.walkTo(0.8 * AREA[0]);
  assert.ok(until(w, 4000, i => i.clip === 'walk'));
  let [x, y] = middle(w);
  assert.equal(w.engine.pointerDown(x, y), 'cat');
  assert.equal(w.engine.pointerUp(), 'click', 'walking');
  w.brain.wallTrip(1);
  assert.ok(until(w, 20000, i => !!i.wall && /climb/.test(i.clip)));
  [x, y] = middle(w);
  assert.equal(w.engine.pointerDown(x, y), 'cat');
  assert.equal(w.engine.pointerUp(), 'click', 'on the wall');
});

test('in front of his box a press on him is his, never the box\'s; the box beside him is still taken', () => {
  const w = world();
  w.engine.restoreScene(saved({ pose: { hub: 'FS', facing: 'right', x: 0.3 }, ball: null, paper: null, box: { x: 0.33 } }));
  w.engine.setBehaviorEnabled(false);
  w.run(1200);
  const [x, y] = middle(w);
  assert.equal(w.engine.pointerDown(x, y), 'cat');
  w.engine.pointerUp();
  const b = w.brain.boxGeom(), r = w.brain.catRect();
  const outside = b.x1 - 4 > r.x + r.w ? b.x1 - 4 : b.x0 + 4;
  assert.equal(w.engine.pointerDown(outside, b.top + b.h / 2), 'box');
  w.engine.pointerCancel();
});
