// world.mjs mounted as the body page mounts it, on a stand-in window (no drawing) and the real host client over a Host
// stand-in, so the wiring between them is what is tested. Terra #267 round 2 P1: a drag in flight when the scene stops
// being kept, with no pointer event after it, must never write the half-way place.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BOX } from '../src/living-world/constants.mjs';
import { saved } from './living-world-fixture.mjs';
import { body, flush } from './living-world-mount-fixture.mjs';

/** The repro: the box at 300 taken and moved to 764, then the next report is refused with session_required. */
async function dragThenLoseTheRead(b) {
  const grip = b.engine.boxGrip();
  assert.ok(grip, 'offered');
  const [x, y] = [grip.x + grip.width / 2, grip.y + grip.height * 0.6];
  b.pointer('pointerdown', x, y);
  b.pointer('pointermove', x + (764 - BOX.x) * b.engine.view.k, y);
  assert.equal(b.engine.box.held, true);
  assert.ok(Math.abs(b.engine.box.x - 764) < 1e-6, 'in the hand, half-way');
  b.refuse(true);
  b.emit({ kind: 'scene-flush' });
  await flush();
  assert.equal(b.host.mode, 'reading', 'the Host stopped counting this body\'s read');
  // no pointer event from here on
  assert.equal(b.engine.box.held, false, 'let go at once');
  assert.equal(b.engine.box.x, BOX.x, 'back where it was kept');
  b.step(5);
  b.refuse(false);
}
const kept = b => Math.round(BOX.x / b.engine.view.worldW * 1e4) / 1e4;
const halfWay = b => Math.round(764 / b.engine.view.worldW * 1e4) / 1e4;

test('a drag in flight when the read is lost, and the new read finds no scene: the new scene starts from the kept place', async () => {
  let answer;
  const b = await body([{ kind: 'scene', status: 'not_found' }, () => new Promise(resolve => { answer = resolve; })]);
  await dragThenLoseTheRead(b);
  const before = b.reports().length;
  answer({ kind: 'scene', status: 'not_found' });
  await flush();
  const first = b.reports()[before];
  assert.ok(first, 'not_found starts and saves the new scene at once');
  assert.ok(first.dirty.includes('box'));
  assert.equal(first.snapshot.box.x, kept(b), `the kept place ${kept(b)}, not the half-way ${halfWay(b)}`);
  for (const report of b.reports()) assert.notEqual(report.snapshot.box?.x, halfWay(b), 'no report ever carried the half-way place');
});

test('a drag in flight when the read is lost, and the new read finds an older scene without the box: it stays at the kept place', async () => {
  let answer;
  const b = await body([{ kind: 'scene', status: 'not_found' }, () => new Promise(resolve => { answer = resolve; })]);
  await dragThenLoseTheRead(b);
  answer({ kind: 'scene', status: 'found', revision: 3, snapshot: saved() });   // saved before bridge 1.9: no box
  await flush();
  assert.equal(b.host.mode, 'saved');
  assert.equal(b.engine.box.x, BOX.x);
  b.emit({ kind: 'scene-flush' });
  await flush();
  const report = b.reports().at(-1);
  assert.ok(report.dirty.includes('box'), 'the older scene had no box: it is written now');
  assert.equal(report.snapshot.box.x, kept(b));
  for (const sent of b.reports()) assert.notEqual(sent.snapshot.box?.x, halfWay(b), 'no report ever carried the half-way place');
  // and from here the box moves again
  const grip = b.engine.boxGrip();
  b.pointer('pointerdown', grip.x + grip.width / 2, grip.y + grip.height / 2);
  b.pointer('pointermove', grip.x + grip.width / 2 + 120, grip.y + grip.height / 2);
  b.pointer('pointerup', grip.x + grip.width / 2 + 120, grip.y + grip.height / 2);
  b.step(2);
  await flush();
  assert.ok(b.reports().at(-1).snapshot.box.x > kept(b), 'a drop after the read is back is written');
});

test('a scene-flush while the box is in the hand saves where it was put down, not where the hand has it', async () => {
  const b = await body([{ kind: 'scene', status: 'not_found' }]);
  const grip = b.engine.boxGrip();
  const [x, y] = [grip.x + grip.width / 2, grip.y + grip.height / 2];
  b.pointer('pointerdown', x, y);
  b.pointer('pointermove', x + 200, y);
  b.emit({ kind: 'scene-flush' });   // the Host hides or quits the body
  await flush();
  assert.equal(b.reports().at(-1).snapshot.box.x, kept(b));
  b.pointer('pointerup', x + 200, y);
  b.step(2);
  await flush();
  assert.ok(b.reports().at(-1).dirty.includes('box') && b.reports().at(-1).snapshot.box.x > kept(b), 'the drop is written');
});

test('whatever the way there, a new scene never starts from a box in the hand (world.mjs onScene)', async () => {
  for (const answer of [{ status: 'not_found' }, { status: 'found', snapshot: saved() }]) {
    const b = await body([{ kind: 'scene', status: 'not_found' }]);
    const grip = b.engine.boxGrip();
    b.pointer('pointerdown', grip.x + grip.width / 2, grip.y + grip.height / 2);
    b.pointer('pointermove', grip.x + grip.width / 2 + 200, grip.y + grip.height / 2);
    b.seam.world.onScene(answer);
    assert.equal(b.engine.box.held, false, answer.status);
    assert.equal(b.engine.box.x, BOX.x, `${answer.status}: from the kept place`);
  }
});
