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
