// Landy 11-28 (F336 home thread #003454): 「纸箱，能不能让我这个移动一下？它挡了我好多东西」. The box can be dragged
// along the floor, never out of the walls and never while he hides in it; its place is saved only while the Host says it
// stores the box (body-area sceneFields, bridge 1.9), so an older Host hears exactly what it heard before.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BOX } from '../src/living-world/constants.mjs';
import { createSceneWatch } from '../src/living-world/scene.mjs';
import { createBodyHostClient, KNOWN_SCENE_FIELDS, SCENE_FIELDS } from '../src/living-world/host-client.mjs';
import { AREA, WORLD, saved, world } from './living-world-fixture.mjs';

/** Him sitting still far from the box, the ball out of the way: the box is free to take. */
function quiet(w) {
  Object.assign(w.engine.cat, { x: 1800, clip: 'fs-idle', i: 0, acc: 0, wall: null, hide: null, pauseUntil: Infinity });
  Object.assign(w.engine.ball, { x: 3000, h: w.engine.K.BR, held: false, pin: false, ceil: false, vx: 0, vh: 0, fresh: false });
  // a Host that stores the box, and this body's scene read came back: the box can be moved (engine.boxMovable)
  w.engine.setSceneFields(KNOWN_SCENE_FIELDS);
  w.engine.sceneKept = () => true;
  return w.engine;
}
/** A point on the box's front wall, dx window px from its centre. */
function onBox(engine, dx = 0) {
  const [x, y, width, height] = engine.boxRect();
  return [x + width / 2 + dx, y + height * 0.6];
}
const area = rect => rect.width * rect.height;

test('a press on the box picks it up; it follows the hand along the floor only, and stops at both walls', () => {
  const w = world();
  const engine = quiet(w);
  const { k, worldW } = engine.view;
  assert.equal(engine.box.x, BOX.x, 'by the left wall, where it always stood');
  const top = engine.boxRect()[1];
  const [x, y] = onBox(engine, -40);
  assert.equal(engine.pointerDown(x, y), 'box');
  assert.equal(engine.box.held, true);
  engine.pointerMove(x + 300, y - 200);
  assert.ok(Math.abs(engine.box.x - (BOX.x + 300 / k)) < 1e-9, 'its centre keeps the offset the hand took it at, and the hand going up does not lift it');
  assert.equal(engine.boxRect()[1], top, 'still standing on the floor');
  engine.pointerMove(x + 1e5, y);
  assert.equal(engine.box.x, worldW - BOX.w / 2, 'the whole box stays inside the right wall');
  engine.pointerMove(x - 1e5, y);
  assert.equal(engine.box.x, BOX.w / 2, 'and inside the left wall');
  engine.pointerMove(x + 600, y);
  const at = engine.box.x;
  assert.equal(engine.pointerUp(), undefined, 'letting go of the box is no call');
  assert.equal(engine.box.held, false);
  engine.pointerMove(x + 900, y);
  assert.equal(engine.box.x, at, 'let go: it stays where you put it');
  const [bx, by] = onBox(engine);
  w.run(400);
  assert.deepEqual(onBox(engine), [bx, by], 'and nothing moves it by itself');
});

test('he and the ball are in front of the box: a press where they overlap it takes them, never the box', () => {
  const w = world();
  const engine = quiet(w);
  Object.assign(engine.cat, { x: BOX.x });   // sitting right in front of it
  const [cx, cy, cw, ch] = engine.catRect(), [bx, by, bw, bh] = engine.boxRect();
  const x = (Math.max(cx, bx) + Math.min(cx + cw, bx + bw)) / 2, y = (Math.max(cy, by) + Math.min(cy + ch, by + bh)) / 2;
  assert.ok(engine.catHit(x, y) && engine.boxHit(x, y), 'a point on both');
  assert.ok(['pet', 'hat'].includes(engine.pointerDown(x, y)));
  engine.pointerMove(x + 200, y);
  assert.equal(engine.box.held, false);
  assert.equal(engine.box.x, BOX.x);
  engine.pointerUp();

  const v = world();
  const other = quiet(v);
  Object.assign(other.ball, { x: BOX.x + 60 });
  const [px, py] = v.ballAt();
  assert.ok(other.boxHit(px, py), 'the ball lies in front of the box');
  assert.equal(other.pointerDown(px, py), 'ball');
  other.pointerMove(px + 200, py - 100);
  assert.equal(other.box.held, false);
  assert.equal(other.box.x, BOX.x);
});

test('while he heads for the box or hides in it, it stays put: a press there is the desktop\'s, as before', () => {
  const w = world();
  const engine = quiet(w);
  engine.cat.pauseUntil = 0;
  engine.startHide();
  assert.equal(engine.cat.hide.phase, 'go');
  assert.equal(engine.hitRects().length, 2, 'him and the ball: the box is not in the click region');
  const [x, y] = onBox(engine, -50);
  assert.ok(engine.boxHit(x, y) && !engine.catHit(x, y), 'a press on the box itself');
  assert.equal(engine.pointerDown(x, y), null);
  engine.pointerMove(x + 300, y);
  engine.pointerUp();
  assert.equal(engine.box.x, BOX.x);
  for (let i = 0; i < 2000 && !engine.cat.hide?.inBox; i++) w.run(16);
  assert.ok(engine.cat.hide?.inBox, 'he got in');
  assert.ok(engine.hitRects().length <= 2, 'still not in the click region');
  assert.equal(engine.pointerDown(x, y), null);
  engine.pointerMove(x + 300, y);
  engine.pointerUp();
  assert.equal(engine.box.x, BOX.x, 'nobody drags a box with him in it');
});

test('he does not go and hide in a box your hand is holding', () => {
  const control = world();
  quiet(control).cat.pauseUntil = 0;
  let hid = false;
  control.run(30000, () => { if (control.engine.cat.hide) hid = true; });
  assert.ok(hid, 'the control: left alone, the first thing he does by himself is hide');

  const w = world();
  const engine = quiet(w);
  engine.cat.pauseUntil = 0;
  assert.equal(engine.pointerDown(...onBox(engine)), 'box');
  let hidHeld = false;
  w.run(30000, () => { if (engine.cat.hide) hidHeld = true; });
  assert.equal(hidHeld, false);
  engine.pointerUp();
});

test('the box is in the click region while it can be moved and fits the budget; it never makes him smaller', () => {
  const w = world();
  const engine = quiet(w);
  const rects = engine.hitRects();
  assert.equal(rects.length, 3, 'him, the ball and the box');
  const [x, y, width, height] = engine.boxRect();
  assert.deepEqual(rects[2], { x: Math.floor(x), y: Math.floor(y), width: Math.ceil(x + width) - Math.floor(x), height: Math.ceil(y + height) - Math.floor(y) });
  const largestFrame = Math.max(...WORLD.frames.map(([, , fw, fh]) => (fw / WORLD.scale) * (fh / WORLD.scale)));
  const withBox = (largestFrame + WORLD.ballD ** 2 + BOX.w * (BOX.rim + BOX.d)) * engine.view.k ** 2;
  assert.ok(withBox <= 0.14 * AREA[0] * AREA[1], `at his default size everything fits: ${(withBox / (AREA[0] * AREA[1]) * 100).toFixed(2)}%`);
  // the biggest size on a small screen: his size is what it was without the box, and the box stays put instead
  const plain = world();
  plain.engine.layout(1280, 720, 480);
  engine.layout(1280, 720, 480);
  assert.equal(engine.view.k, plain.engine.view.k, 'the same size as for a Host that does not store the box');
  assert.equal(engine.boxOffered(), false, 'too big to fit with the box: the box is not offered');
  assert.equal(engine.hitRects().length, 2);
  const [bx, by] = onBox(engine);
  assert.notEqual(engine.pointerDown(bx, by), 'box');
  engine.pointerUp();
  // somewhat smaller, it fits again, and the rects the Host is sent stay inside its 15%
  engine.layout(1280, 720, 200);
  assert.equal(engine.boxOffered(), true);
  const [clip, at] = Object.entries(WORLD.clips).flatMap(([name, c]) => c.frames.map((frame, i) => [name, i, frame]))
    .find(([, , frame]) => (WORLD.frames[frame][2] / WORLD.scale) * (WORLD.frames[frame][3] / WORLD.scale) === largestFrame);
  Object.assign(engine.cat, { clip, i: at, x: 640 / engine.view.k, y: 0, wall: null });
  Object.assign(engine.ball, { x: 1100 / engine.view.k });
  const region = engine.hitRects();
  assert.equal(region.length, 3);
  const share = region.reduce((sum, rect) => sum + area(rect), 0) / (1280 * 720);
  assert.ok(share <= 0.15, `the rects the Host is sent: ${(share * 100).toFixed(2)}% of the work area`);
});

test('a smaller work area puts the box back inside the walls, with him in it', () => {
  const w = world();
  const engine = quiet(w);
  const [x, y] = onBox(engine);
  engine.pointerDown(x, y);
  engine.pointerMove(x + 1e5, y);
  engine.pointerUp();
  assert.equal(engine.box.x, engine.view.worldW - BOX.w / 2);
  engine.layout(800, 600);
  assert.equal(engine.box.x, engine.view.worldW - BOX.w / 2, 'against the new right wall');
  const [bx, , bw] = engine.boxRect();
  assert.ok(bx >= 0 && bx + bw <= 800 + 1e-9, JSON.stringify(engine.boxRect()));
  engine.layout(...AREA);
  assert.equal(engine.box.x, 800 / engine.view.k - BOX.w / 2, 'a bigger one leaves it where it is');

  // hidden in it when the screen shrinks: he moves with the box
  engine.cat.pauseUntil = 0;
  engine.startHide();
  for (let i = 0; i < 2000 && engine.cat.hide?.phase !== 'gone'; i++) w.run(16);
  assert.equal(engine.cat.hide?.phase, 'gone');
  const inside = engine.cat.x - engine.box.x;
  engine.layout(700, 600);
  assert.equal(engine.box.x, engine.view.worldW - BOX.w / 2);
  assert.ok(Math.abs(engine.cat.x - engine.box.x - inside) < 1e-9, 'still in the same place inside it');
});

test('restore: a saved place comes back (kept on screen); a scene with no place for it leaves it where it stands', () => {
  const w = world();
  const engine = quiet(w);
  engine.restoreScene(saved({ box: { x: 0.4 } }));
  assert.ok(Math.abs(engine.box.x - 0.4 * engine.view.worldW) < 1e-9);
  engine.restoreScene(saved({ box: { x: 0 } }));
  assert.equal(engine.box.x, BOX.w / 2, 'never through the left wall');
  engine.restoreScene(saved({ box: { x: 1 } }));
  assert.equal(engine.box.x, engine.view.worldW - BOX.w / 2, 'never through the right wall');
  for (const box of [undefined, { x: 1.5 }, { x: '0.4' }, null]) {
    const v = world();
    const fresh = quiet(v);
    const [x, y] = onBox(fresh);
    fresh.pointerDown(x, y);
    fresh.pointerMove(x + 400, y);
    const stands = fresh.box.x;
    fresh.restoreScene(saved(box === undefined ? {} : { box }));
    assert.equal(fresh.box.x, stands, `${JSON.stringify(box)}: where it stands (a fresh body: its default place)`);
    assert.equal(fresh.box.held, false, 'a restore lets go of it, as of the ball');
  }
});

test('the snapshot carries the box only while the Host stores it', () => {
  const w = world();
  const engine = quiet(w);
  engine.setSceneFields(SCENE_FIELDS);
  assert.equal(Object.hasOwn(engine.snapshot(), 'box'), false, 'before the Host names it');
  engine.setSceneFields(KNOWN_SCENE_FIELDS);
  assert.deepEqual(engine.snapshot().box, { x: Math.round(BOX.x / engine.view.worldW * 1e4) / 1e4 });
  const [x, y] = onBox(engine);
  engine.pointerDown(x, y);
  engine.pointerMove(x + 500, y);
  engine.pointerUp();
  const snap = engine.snapshot();
  assert.ok(snap.box.x > 0 && snap.box.x < 1);
  assert.deepEqual(Object.keys(snap.box), ['x']);
  assert.equal(engine.restoreScene(snap), true);
  assert.deepEqual(engine.snapshot().box, snap.box, 'what is saved comes back the same');
  engine.setSceneFields(SCENE_FIELDS);
  assert.equal(Object.hasOwn(engine.snapshot(), 'box'), false, 'a Host that stops naming it never sees it again');
});

/** Engine + scene watch + the real host client, with the Host's events: publishes like world.mjs. */
function hosted({ sceneGet = () => ({ kind: 'scene', status: 'not_found' }), report = () => ({ kind: 'ok' }) } = {}) {
  const w = world();
  quiet(w);
  w.engine.setSceneFields(SCENE_FIELDS);   // from here the Host's own announcements and scene read decide, as in world.mjs
  const sent = [];
  const listeners = new Set();
  const bridge = {
    async request(command) {
      sent.push(structuredClone(command));
      return command.kind === 'scene.get' ? sceneGet() : command.kind === 'scene.report' ? report(command) : { kind: 'ok' };
    },
    subscribe(callback) { listeners.add(callback); return () => listeners.delete(callback); },
  };
  const timers = { setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {} };
  const client = createBodyHostClient({ bridge, timers, visibility: { hidden: () => false, subscribe: () => () => {} } });
  w.engine.sceneKept = () => client.mode === 'saved';   // as world.mjs wires it
  const watch = createSceneWatch(w.engine, () => { void client.sceneChanged(); });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const emit = event => { for (const callback of listeners) callback(event); };
  const reports = () => sent.filter(command => command.kind === 'scene.report');
  const drag = dx => {
    const [x, y] = onBox(w.engine);
    assert.equal(w.engine.pointerDown(x, y), 'box');
    for (let i = 1; i <= 4; i++) { w.engine.pointerMove(x + dx * i / 4, y); watch.check(); }
    w.engine.pointerUp();
    watch.check();
  };
  const start = async () => {
    await client.start({
      snapshot: () => w.engine.snapshot(), onScene: () => watch.reset(), onArea: (width, height) => w.engine.layout(width, height),
      onPreferences() {}, onSceneFields: fields => w.engine.setSceneFields(fields),
    });
    await flush();
  };
  return { ...w, client, watch, emit, flush, reports, drag, start, sent };
}
const carriesBox = report => report.dirty.includes('box') || Object.hasOwn(report.snapshot, 'box');

test('an older Host (no sceneFields): the box stands where it always stood, nothing about it is sent, and every other report is as before', async () => {
  const h = hosted();
  await h.start();
  h.emit({ kind: 'body-area', width: AREA[0], height: AREA[1] });
  assert.deepEqual(h.reports().map(report => report.dirty), [[...SCENE_FIELDS]], 'the new scene, with the six fields of bridge 1.8');
  const before = h.engine.box.x;
  const [x, y] = onBox(h.engine);
  assert.equal(h.engine.boxMovable(), false);
  assert.equal(h.engine.pointerDown(x, y), null, 'a press on it is the desktop\'s: no move a restart would undo (F317 265)');
  h.engine.pointerMove(x + 500, y); h.engine.pointerUp(); h.watch.check();
  assert.equal(h.engine.box.x, before);
  assert.equal(h.engine.hitRects().length, 2, 'not in the click region');
  await h.flush();
  assert.equal(h.reports().length, 1);
  h.emit({ kind: 'scene-flush' });
  await h.flush();
  assert.equal(h.reports().length, 2);
  assert.deepEqual(h.reports().at(-1).dirty, []);
  assert.equal(h.reports().some(carriesBox), false, 'the field is never sent');
  assert.deepEqual(h.client.sceneFields, SCENE_FIELDS);
});

test('a Host that names box: a drag is written at once; repeats and unknown names change nothing; a later body-area without it stops it', async () => {
  const h = hosted();
  await h.start();
  h.emit({ kind: 'body-area', width: AREA[0], height: AREA[1], sceneFields: ['box'] });
  assert.deepEqual(h.client.sceneFields, KNOWN_SCENE_FIELDS);
  h.drag(500);
  await h.flush();
  const moved = h.reports().at(-1);
  assert.equal(h.reports().length, 2, 'the drop is a moment');
  assert.deepEqual(moved.dirty, ['box'], 'only the box moved');
  assert.ok(Math.abs(moved.snapshot.box.x - h.engine.box.x / h.engine.view.worldW) < 1e-4);
  assert.equal(Object.keys(moved.snapshot).length, 1 + KNOWN_SCENE_FIELDS.length);

  h.emit({ kind: 'body-area', width: AREA[0], height: AREA[1], sceneFields: ['pose', 'box', 'box', 'clock', 'lastSolo'] });
  assert.deepEqual(h.client.sceneFields, KNOWN_SCENE_FIELDS, 'a repeat and an unknown name are ignored');
  h.drag(-200);
  await h.flush();
  assert.deepEqual(h.reports().at(-1).dirty, ['box']);
  const [x, y] = onBox(h.engine);
  h.engine.pointerDown(x, y); h.engine.pointerUp(); h.watch.check();   // picked up and put down where it was
  await h.flush();
  assert.equal(h.reports().length, 3, 'a box put back where it was is no moment');

  h.emit({ kind: 'body-area', width: AREA[0], height: AREA[1], standHeight: 150 });   // a late announcement without the list
  assert.deepEqual(h.client.sceneFields, SCENE_FIELDS);
  h.emit({ kind: 'scene-flush' });
  await h.flush();
  assert.equal(h.reports().length, 4);
  assert.equal(carriesBox(h.reports().at(-1)), false, 'no longer sent');
  h.emit({ kind: 'body-area', width: AREA[0], height: AREA[1], sceneFields: KNOWN_SCENE_FIELDS });
  h.emit({ kind: 'scene-flush' });
  await h.flush();
  assert.deepEqual(h.reports().at(-1).dirty, ['box'], 'named again: written again, though it has not moved since the last write');

  h.emit({ kind: 'body-area', width: AREA[0], height: AREA[1], sceneFields: ['pose', 'clock'] });
  assert.deepEqual(h.client.sceneFields, SCENE_FIELDS, 'a list without box is no box');
  const before = h.reports().length;
  const [bx, by] = onBox(h.engine);
  assert.equal(h.engine.pointerDown(bx, by), null, 'no longer stored: it no longer moves either (F317 265)');
  h.engine.pointerUp(); h.watch.check();
  await h.flush();
  assert.equal(h.reports().length, before);
  h.emit({ kind: 'scene-flush' });
  await h.flush();
  assert.equal(carriesBox(h.reports().at(-1)), false, 'and the box is not sent');
  for (const report of h.reports()) assert.ok(report.dirty.length <= 7 && new Set(report.dirty).size === report.dirty.length);
});

test('a Host that names box, before this body\'s scene read is back: the box does not move yet', async () => {
  const w = world();
  quiet(w);
  w.engine.setSceneFields(KNOWN_SCENE_FIELDS);
  w.engine.sceneKept = () => false;
  const [x, y] = onBox(w.engine);
  assert.equal(w.engine.pointerDown(x, y), null);
  w.engine.pointerUp();
  w.engine.sceneKept = () => true;
  assert.equal(w.engine.pointerDown(x, y), 'box', 'once the read is back it can be taken');
});

test('the Host stops storing the box while it is in the hand: it goes back where it was kept', () => {
  const w = world();
  const engine = quiet(w);
  const [x, y] = onBox(engine);
  assert.equal(engine.pointerDown(x, y), 'box');
  engine.setSceneFields(SCENE_FIELDS);
  assert.equal(engine.box.held, false);
  assert.equal(engine.snapshot().box, undefined);
});

test('a scene that cannot be read: the box stands still, and nothing about it is sent (Terra #267 P1)', async () => {
  const h = hosted({ sceneGet: () => ({ kind: 'scene', status: 'error', reason: 'unavailable' }) });
  await h.start();
  h.emit({ kind: 'body-area', width: AREA[0], height: AREA[1], sceneFields: ['box'] });
  assert.equal(h.client.mode, 'unsaved');
  const before = h.engine.box.x;
  const [x, y] = onBox(h.engine);
  assert.equal(h.engine.pointerDown(x, y), null, 'a place that a restart would undo is never offered');
  h.engine.pointerMove(x + 400, y); h.engine.pointerUp(); h.watch.check();
  assert.equal(h.engine.box.x, before);
  assert.equal(h.engine.hitRects().length, 2);
});

test('a Host that stops counting this body mid-session: while it reads again the box does not move, and a drag under way goes back (Terra #267 P1)', async () => {
  let lost = false;
  let reread = () => ({ kind: 'scene', status: 'found', snapshot: h.engine.snapshot() });
  let pending;
  const h = hosted({
    sceneGet: () => (lost ? new Promise(resolve => { pending = () => resolve(reread()); }) : { kind: 'scene', status: 'not_found' }),
    report: () => (lost ? { kind: 'error', code: 'session_required' } : { kind: 'ok' }),
  });
  await h.start();
  h.emit({ kind: 'body-area', width: AREA[0], height: AREA[1], sceneFields: ['box'] });
  assert.equal(h.client.mode, 'saved');
  const [x, y] = onBox(h.engine);
  assert.equal(h.engine.pointerDown(x, y), 'box');
  const from = h.engine.box.x;
  h.engine.pointerMove(x + 200, y); h.watch.check();
  lost = true;
  h.emit({ kind: 'scene-flush' });   // the report is refused: session_required starts a new read
  await h.flush();
  assert.equal(h.client.mode, 'reading');
  h.engine.pointerMove(x + 400, y);
  assert.equal(h.engine.box.held, false, 'let go');
  assert.equal(h.engine.box.x, from, 'back where it was kept');
  assert.equal(h.engine.pointerDown(x, y), null, 'not while the read is in flight');
  h.engine.pointerUp();
  lost = false;
  pending();
  await h.flush();
  assert.equal(h.client.mode, 'saved');
  assert.equal(h.engine.pointerDown(x, y), 'box', 'the read is back: it can be moved again');
});
