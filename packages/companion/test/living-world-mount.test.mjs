// world.mjs mounted as the body page mounts it (the director inside), on a stand-in window and the real host client over a
// Host stand-in, so the wiring between them is what is tested. The card engine's contracts, kept for the director:
// Terra #267 round 2 P1 (a drag in flight when the scene stops being kept must never write the half-way place), the
// cancellation paths, F317 review 2674 (a reused body belongs to the scene just read) and the first empty read.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { saved } from './living-world-fixture.mjs';
import { body, flush, grip } from './living-world-mount-fixture.mjs';

/** He sits at 0.8, his box at 0.2. */
const apart = (extra = {}) => ({ kind: 'scene', status: 'found', revision: 2, snapshot: saved({ pose: { hub: 'FS', facing: 'left', x: 0.8 }, ball: null, paper: null, box: { x: 0.2 }, ...extra }) });

async function dragThenLoseTheRead(b) {
  const [x, y] = grip(b);
  b.pointer('pointerdown', x, y);
  b.pointer('pointermove', x + 300, y);
  assert.ok(b.brain.T.box.x > 0.2 * 1440 + 250, 'in the hand, half-way');
  b.refuse(true);
  b.emit({ kind: 'scene-flush' });
  await flush();
  assert.equal(b.host.mode, 'reading', 'the Host stopped counting this body\'s read');
  // no pointer event from here on
  assert.equal(b.engine.boxGrip(), null, 'let go at once, and not offered while it reads again');
  assert.equal(b.engine.snapshot().box.x, 0.2, 'back where it was kept');
  b.step(5);
  b.refuse(false);
}

test('a drag in flight when the read is lost, and the new read finds no scene: a new scene, and nothing half-way was ever written', async () => {
  let answer;
  const b = await body([apart(), () => new Promise(resolve => { answer = resolve; })]);
  await dragThenLoseTheRead(b);
  answer({ kind: 'scene', status: 'not_found' });
  await flush();
  for (const report of b.reports()) assert.ok(!report.snapshot.box || report.snapshot.box.x === 0.2, 'no report ever carried the half-way place');
});

test('a drag in flight when the read is lost, and the new read finds the same scene: the box is where it was kept and moves again', async () => {
  let answer;
  const b = await body([apart(), () => new Promise(resolve => { answer = resolve; })]);
  await dragThenLoseTheRead(b);
  answer(apart());
  await flush();
  assert.equal(b.host.mode, 'saved');
  assert.equal(b.engine.snapshot().box.x, 0.2);
  b.step(3);   // he is back in the restored scene on the next frame
  const [x, y] = grip(b);
  b.pointer('pointerdown', x, y);
  b.pointer('pointermove', x + 150, y);
  b.pointer('pointerup', x + 150, y);
  b.step(2);
  await flush();
  assert.ok(b.reports().at(-1).dirty.includes('box') && b.reports().at(-1).snapshot.box.x > 0.2, 'a drop after the read is back is written');
});

test('a scene-flush while the box is in the hand saves where it was put down, not where the hand has it', async () => {
  const b = await body([apart()]);
  const [x, y] = grip(b);
  b.pointer('pointerdown', x, y);
  b.pointer('pointermove', x + 200, y);
  b.emit({ kind: 'scene-flush' });   // the Host hides or quits the body
  await flush();
  assert.equal(b.reports().at(-1).snapshot.box.x, 0.2);
  b.pointer('pointerup', x + 200, y);
  b.step(2);
  await flush();
  assert.ok(b.reports().at(-1).dirty.includes('box') && b.reports().at(-1).snapshot.box.x > 0.2, 'the drop is written');
});

// resized while the box is in the hand (Terra #339, the card's #274 contract kept for the director): where it was kept
// moves with the floor (its share of it, inside the new walls), so a flush saves that place and a cancel puts it back on
// screen; the hand goes on from where it is; with no room left for a grip it is let go where it stands, a drop like any other
const farBox = () => ({ kind: 'scene', status: 'found', revision: 2, snapshot: saved({ pose: { hub: 'FS', facing: 'right', x: 0.2 }, ball: null, paper: null, box: { x: 0.75 } }) });
const boxOnScreen = (b, width) => { const g = b.brain.boxGeom(); return g.x0 >= 0 && g.x1 <= width; };

test('resized while the box is in the hand: a flush saves where it was kept, at its share of the new floor; a cancel puts it back there, on screen', async () => {
  const b = await body([farBox()]);
  const [x, y] = grip(b);
  b.pointer('pointerdown', x, y);
  b.pointer('pointermove', x - 120, y);
  b.emit({ kind: 'body-area', width: 800, height: 600, sceneFields: ['box'] });
  assert.ok(b.engine.boxGrip(), 'room for a grip on the new floor');
  assert.equal(b.engine.debug().box.held, true, 'still in the hand');
  b.emit({ kind: 'scene-flush' });
  await flush();
  assert.ok(Math.abs(b.reports().at(-1).snapshot.box.x - 0.75) < 0.01, `the kept place, at its share (${b.reports().at(-1).snapshot.box.x})`);
  b.pointer('pointercancel', x - 120, y);
  assert.ok(Math.abs(b.brain.T.box.x - 0.75 * 800) < 1, `back where it was kept (${b.brain.T.box.x})`);
  assert.ok(boxOnScreen(b, 800), 'on screen');
});

test('resized while the box is in the hand against a wall: clamped inside the new wall, still held, and the hand goes on from where it is', async () => {
  const b = await body([farBox()]);
  const [x, y] = grip(b);
  b.pointer('pointerdown', x, y);
  b.pointer('pointermove', x + 5000, y);   // against the right wall
  b.emit({ kind: 'body-area', width: 1180, height: 700, sceneFields: ['box'] });
  assert.equal(b.engine.debug().box.held, true);
  assert.ok(boxOnScreen(b, 1180), 'inside the new right wall');
  const at = b.brain.T.box.x;
  b.pointer('pointermove', x + 5000 - 60, y);
  assert.ok(Math.abs(b.brain.T.box.x - (at - 60)) < 1, `no jump: 60 px left of where it stood (${at} -> ${b.brain.T.box.x})`);
  b.pointer('pointerup', x + 5000 - 60, y);
  b.step(2);
  await flush();
  const last = b.reports().at(-1);
  assert.ok(last.dirty.includes('box') && Math.abs(last.snapshot.box.x - b.brain.T.box.x / 1180) < 0.01, 'the drop is written where it stands');
});

test('resized while the box is in the hand, with no room left for a grip: let go where it stands, written like any drop; the hand no longer moves it', async () => {
  const b = await body([farBox()]);
  const [x, y] = grip(b);
  b.pointer('pointerdown', x, y);
  b.pointer('pointermove', x - 150, y);
  const before = b.reports().length;
  b.emit({ kind: 'body-area', width: 1024, height: 640, standHeight: 250, sceneFields: ['box'] });
  assert.equal(b.engine.boxGrip(), null, 'no room for a grip');
  assert.equal(b.engine.debug().box.held, false, 'let go');
  const stands = b.brain.T.box.x;
  assert.ok(boxOnScreen(b, 1024));
  b.pointer('pointermove', x - 400, y);
  assert.equal(b.brain.T.box.x, stands, 'the hand no longer moves it');
  b.pointer('pointerup', x - 400, y);
  b.step(3);
  await flush();
  const drops = b.reports().slice(before).filter(r => r.dirty.includes('box'));
  assert.equal(drops.length, 1, 'one drop');
  assert.ok(Math.abs(drops[0].snapshot.box.x - stands / 1024) < 0.01, 'where it stands');
});

// the scene is read but his atlases are still loading (Terra #339): he has not started yet, and a flush then (the body
// switched or closed straight away) must save the kept pose, not the stand-in he waits in
test('a flush after the scene is read but before his atlases are in saves the kept pose, also across a resize; once he starts he is there', async () => {
  const kept = { kind: 'scene', status: 'found', revision: 2, snapshot: saved({ pose: { hub: 'LOAF', facing: 'left', x: 0.75 }, ball: null, paper: null, box: { x: 0.2 } }) };
  const b = await body([kept], { holdAtlases: true });
  await flush();
  assert.equal(b.engine.brain.ready(), false, 'not started yet');
  b.emit({ kind: 'scene-flush' });
  await flush();
  const pose = b.reports().at(-1)?.snapshot.pose;
  assert.deepEqual(pose && { hub: pose.hub, facing: pose.facing }, { hub: 'LOAF', facing: 'left' });
  assert.ok(Math.abs(pose.x - 0.75) < 0.01, `where he was kept (${pose.x})`);
  assert.equal(b.reports().at(-1).dirty.includes('pose'), false, 'nothing about him changed');
  b.emit({ kind: 'body-area', width: 1000, height: 700, sceneFields: ['box'] });
  b.emit({ kind: 'scene-flush' });
  await flush();
  assert.ok(Math.abs(b.reports().at(-1).snapshot.pose.x - 0.75) < 0.01, 'still his share of the floor after a resize');
  b.loadAtlases();
  await flush();
  b.step(4);
  const d = b.engine.debug();
  assert.equal(d.hub, 'LOAF');
  assert.equal(d.facing, -1);
  assert.ok(Math.abs(d.fx / 1000 - 0.75) < 0.02, `he starts where he was kept (${d.fx})`);
});

test('a flush before his atlases are in, with no kept scene: the place he will start at, not a stand-in at the edge', async () => {
  const b = await body([{ kind: 'scene', status: 'not_found' }], { holdAtlases: true });
  await flush();
  b.emit({ kind: 'scene-flush' });
  await flush();
  const report = b.reports().at(-1);
  if (report) assert.ok(Math.abs(report.snapshot.pose.x - 0.42) < 0.01, `where he will start (${report.snapshot.pose.x})`);
  b.loadAtlases();
  await flush();
  b.step(4);
  assert.ok(Math.abs(b.engine.debug().fx / 1440 - 0.42) < 0.1, 'he starts near there (at the nearest idle spot)');
});

for (const event of ['pointercancel', 'lostpointercapture', 'hidden', 'scene-lost', 'another-press']) {
  test(`${event} puts the box back where it was; a later pointerup cannot commit the cancelled move`, async () => {
    const b = await body([apart()]);
    const [x, y] = grip(b);
    const before = b.reports().length;
    b.pointer('pointerdown', x, y);
    b.pointer('pointermove', x + 240, y - 100);
    if (event === 'hidden') b.visibility('hidden');
    else if (event === 'scene-lost') b.seam.world.onSceneLost();
    else if (event === 'another-press') b.pointer('pointerdown', 10, 10, 2);
    else b.pointer(event, x + 240, y - 100);
    assert.equal(b.engine.snapshot().box.x, 0.2);
    assert.ok(Math.abs(b.brain.T.box.x - 0.2 * 1440) < 1, 'drawn back where it was');
    b.pointer('pointerup', x + 240, y - 100);
    if (event === 'hidden') b.visibility('visible');
    b.step(2);
    await flush();
    assert.equal(b.reports().slice(before).some(r => r.dirty.includes('box')), false, 'cancellation is not a drop');
  });
}

test('a gift accepted while the first read is pending is kept when the read finds no scene, and saved as the first scene', async () => {
  let answer;
  const b = await body([() => new Promise(resolve => { answer = resolve; })], { waitForRead: false });
  b.emit({ kind: 'body-gift', gift: 'box' });
  b.step(3);
  const placed = b.engine.snapshot().box;
  assert.ok(placed, 'the box he was given');
  answer({ kind: 'scene', status: 'not_found' });
  await b.started;
  await flush();
  assert.deepEqual(b.engine.snapshot().box, placed, 'a new body is already its first scene');
  assert.deepEqual(b.reports()[0].snapshot.box, placed, 'the first archive starts from what this body shows');
});

test('a failed first read keeps playing without writing; a later empty read keeps what he has', async () => {
  let answer;
  const b = await body([() => new Promise(resolve => { answer = resolve; }), { kind: 'scene', status: 'not_found' }], { waitForRead: false });
  b.emit({ kind: 'body-gift', gift: 'box' });
  b.step(3);
  const placed = b.engine.snapshot().box;
  answer({ kind: 'scene', status: 'error', reason: 'unavailable' });
  await b.started;
  assert.equal(b.host.mode, 'unsaved');
  assert.equal(b.reports().length, 0);
  assert.equal(b.engine.boxGrip(), null, 'an unread scene cannot offer a move it cannot keep');
  b.retry();
  await flush();
  assert.equal(b.host.mode, 'saved');
  assert.deepEqual(b.reports()[0].snapshot.box, placed);
});

// F317 review 2674: switching from scene A to B (the Host's duty cat changed) never carries A into B
const sceneA = apart({ box: { x: 0.75 }, paper: { x: 0.82, side: 1, key: 'here' }, ball: { x: 0.6, h: 0, ceil: false } });
async function switchFromA(answerB) {
  let resolveB;
  const b = await body([sceneA, () => new Promise(resolve => { resolveB = resolve; })]);
  assert.equal(b.engine.snapshot().box.x, 0.75);
  b.refuse(true);
  b.emit({ kind: 'scene-flush' });
  await flush();
  assert.equal(b.host.mode, 'reading');
  b.refuse(false);
  const before = b.reports().length;
  resolveB(answerB);
  await flush();
  return { ...b, before };
}

test('A to B with no archive starts a fresh scene: no box, ball or sheet of A comes along', async () => {
  const b = await switchFromA({ kind: 'scene', status: 'not_found' });
  const report = b.reports()[b.before];
  assert.ok(report, 'the new scene is saved through the ordinary Host client');
  assert.equal(report.snapshot.box, undefined, 'no box (B never had one)');
  assert.equal(report.snapshot.ball, null);
  assert.ok(!report.snapshot.paper || report.snapshot.paper.x !== 0.82, 'not A\'s sheet');
});

test('A to an older B archive restores B: its sheet, no box (it had none), and A\'s box is not written into B', async () => {
  const b = await switchFromA({ kind: 'scene', status: 'found', revision: 2, snapshot: saved({ paper: { x: 0.28 }, ball: null }) });
  assert.equal(b.engine.snapshot().paper.x, 0.28);
  assert.equal(b.engine.snapshot().box, undefined);
  b.emit({ kind: 'scene-flush' });
  await flush();
  for (const report of b.reports().slice(b.before)) assert.notEqual(report.snapshot.box?.x, 0.75);
});

test('A to B with its own box restores B\'s place, an edge place kept on screen', async () => {
  for (const x of [0.31, 1]) {
    const b = await switchFromA({ kind: 'scene', status: 'found', revision: 2, snapshot: saved({ box: { x } }) });
    const g = b.brain.boxGeom();
    assert.ok(g.x0 >= 0 && g.x1 <= 1440, `on screen (${x})`);
    const kept = b.engine.snapshot().box.x;
    assert.ok(x < 1 ? Math.abs(kept - x) < 0.005 : kept > 0.85 && kept < 1, `kept at ${kept}`);
  }
});

test('a failed B read does not initialize or write a replacement archive', async () => {
  const b = await switchFromA({ kind: 'scene', status: 'error', reason: 'unavailable' });
  assert.equal(b.host.mode, 'unsaved');
  assert.equal(b.engine.snapshot().box.x, 0.75, 'failure alone does not erase the scene he is in');
  b.emit({ kind: 'scene-flush' });
  b.step(3);
  await flush();
  assert.equal(b.reports().length, b.before, 'no write is made under B without a successful read');
  assert.equal(b.engine.boxGrip(), null);
});

test('a short press on him opens the companion menu; a press on the box or on empty space does not', async () => {
  const b = await body([apart()]);
  const menus = () => b.sent.filter(c => c.kind === 'body.menu').length;
  const r = b.engine.anchorRect();
  b.pointer('pointerdown', 5, 5); b.pointer('pointerup', 5, 5);
  const [x, y] = grip(b); b.pointer('pointerdown', x, y); b.pointer('pointerup', x, y);
  await flush();
  assert.equal(menus(), 0);
  // his drawn pixels decide (no hit canvas here: his frame's box)
  b.pointer('pointerdown', r.x + r.width / 2, r.y + r.height / 2); b.pointer('pointerup', r.x + r.width / 2, r.y + r.height / 2);
  await flush();
  assert.equal(menus(), 1);
});

test('a body-gift event reaches him; an unknown toy does nothing', async () => {
  const b = await body([apart({ pose: { hub: 'FS', facing: 'right', x: 0.3 }, box: undefined })]);
  b.emit({ kind: 'body-gift', gift: 'plane' });
  b.step(2);
  assert.equal(b.brain.planeState()?.phase, 'fly');
  const play = b.brain.info().play;
  assert.match(play ?? '', /^plane:/, 'he is after it');
  b.emit({ kind: 'body-gift', gift: 'mouse' });
  b.step(2);
  assert.match(b.brain.info().play ?? '', /^plane:/, 'still after the plane');
  assert.equal(b.brain.info().gift, null, 'nothing new waits');
});

test('a found scene is not written back by itself: he takes up his kept pose and nothing is reported', async () => {
  for (const pose of [{ hub: 'FS', facing: 'right', x: 0.5 }, { hub: 'SS', facing: 'left', x: 0.3 }]) {
    const b = await body([{ kind: 'scene', status: 'found', revision: 3, snapshot: saved({ pose, ball: { x: 0.62 }, paper: { x: 0.18 } }) }]);
    b.emit({ kind: 'body-preferences', behaviorEnabled: false });   // he stays as he is: anything reported would be the watch's own doing
    b.step(40);
    assert.equal(b.brain.info().hub, pose.hub);
    assert.deepEqual(b.reports(), [], `${pose.hub}: nothing written back`);
  }
});

// what a kept scene left unfinished (Terra #339; F336 Phase C: the beret askew, a draft or a groom stays until he really
// takes it up): an old scene's flush keeps them, before he starts and while they wait; then he takes them up himself
const unfinished = extra => ({ kind: 'scene', status: 'found', revision: 4, snapshot: saved({ pose: { hub: 'FS', facing: 'right', x: 0.5 }, ball: null, box: { x: 0.2 }, ...extra }) });
const kept = r => ({ askew: r.snapshot.hat.askew, activity: r.snapshot.activity, lastSolo: r.snapshot.lastSolo });
const untouched = r => ['hat', 'activity', 'lastSolo'].filter(field => r.dirty.includes(field));

test('an old scene with the beret askew and a groom left half-way: a flush keeps both, before he starts and while he dazes; then he puts the beret right and grooms', async () => {
  const b = await body([unfinished({ paper: null, hat: { askew: true }, activity: { kind: 'groom', frame: 12 }, lastSolo: 'groom' })], { holdAtlases: true });
  await flush();
  b.emit({ kind: 'scene-flush' });
  await flush();
  assert.deepEqual(kept(b.reports().at(-1)), { askew: true, activity: { kind: 'groom', frame: 12 }, lastSolo: 'groom' }, 'before his atlases are in');
  assert.deepEqual(untouched(b.reports().at(-1)), []);
  b.loadAtlases();
  await flush();
  b.step(4);
  assert.equal(b.brain.info().clip, 'fs-hat', 'he comes back with it askew, dazed');
  b.emit({ kind: 'scene-flush' });
  await flush();
  assert.deepEqual(kept(b.reports().at(-1)), { askew: true, activity: { kind: 'groom', frame: 12 }, lastSolo: 'groom' }, 'while he dazes, the groom waits');
  assert.deepEqual(untouched(b.reports().at(-1)), []);
  const seen = new Set();
  for (let n = 0; n < 900 && !seen.has('ss-groom'); n++) { b.step(1); seen.add(b.brain.info().clip); }
  assert.ok(seen.has('ss-groom'), `he grooms (${[...seen].join(' ')})`);
  b.emit({ kind: 'scene-flush' });
  await flush();
  const now = b.reports().at(-1).snapshot;
  assert.equal(now.hat.askew, false, 'the beret is right again');
  assert.equal(now.activity.kind, 'groom', 'the groom under way is the one saved now');
  assert.equal(now.lastSolo, 'groom');
});

test('an old scene with a draft half-way: a flush keeps it; he sits by his sheet and studies it again', async () => {
  const b = await body([unfinished({ paper: { x: 0.56 }, activity: { kind: 'draft', frame: 30 }, lastSolo: 'draft' })], { holdAtlases: true });
  await flush();
  b.emit({ kind: 'scene-flush' });
  await flush();
  assert.deepEqual(kept(b.reports().at(-1)), { askew: false, activity: { kind: 'draft', frame: 30 }, lastSolo: 'draft' });
  assert.deepEqual(untouched(b.reports().at(-1)), []);
  b.loadAtlases();
  await flush();
  let drafting = false;
  for (let n = 0; n < 200 && !drafting; n++) { b.step(1); drafting = b.brain.info().clip === 'fs-draft'; }
  assert.ok(drafting, 'he takes his draft up again');
  assert.equal(b.brain.info().facing, 1, 'facing his sheet');
  b.emit({ kind: 'scene-flush' });
  await flush();
  assert.equal(b.reports().at(-1).snapshot.activity.kind, 'draft');
  assert.equal(b.reports().at(-1).snapshot.lastSolo, 'draft');
});

test('a kept scene whose draft has no sheet left: nothing to go on with (as on the card); the last solo stays', async () => {
  const b = await body([unfinished({ paper: null, activity: { kind: 'draft', frame: 30 }, lastSolo: 'hide' })]);
  b.step(40);
  b.emit({ kind: 'scene-flush' });
  await flush();
  const r = b.reports().at(-1);
  assert.equal(r.snapshot.activity.kind, null);
  assert.equal(r.snapshot.lastSolo, 'hide', 'the card\'s last solo is kept as it was');
  assert.equal(r.dirty.includes('lastSolo'), false);
});
