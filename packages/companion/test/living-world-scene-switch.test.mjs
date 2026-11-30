// F317 review 2674: a reused body belongs to the scene just read, including a missing/older archive.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BOX } from '../src/living-world/constants.mjs';
import { body, flush } from './living-world-mount-fixture.mjs';
import { saved, world } from './living-world-fixture.mjs';

const answerA = { kind: 'scene', status: 'found', revision: 7, snapshot: saved({
  box: { x: 0.75 }, paper: { x: 0.82 }, hat: { askew: true }, lastSolo: 'groom',
}) };

async function switchFromA(answerB) {
  let resolveB;
  const b = await body([answerA, () => new Promise(resolve => { resolveB = resolve; })]);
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

test('A to B with no archive starts a fresh scene, including the box, without copying A into B', async () => {
  const b = await switchFromA({ kind: 'scene', status: 'not_found' });
  const expected = world().engine;
  expected.setSceneFields(['box']);
  const report = b.reports()[b.before];
  assert.ok(report, 'the new scene is saved through the ordinary Host client');
  assert.deepEqual(report.snapshot, expected.snapshot(), 'no field from A becomes B’s initial archive');
  assert.ok(report.dirty.includes('box'));
});

test('A to an older B archive restores B and uses the default box, clamped for the current floor', async () => {
  const b = await switchFromA({ kind: 'scene', status: 'found', revision: 2, snapshot: saved({ paper: { x: 0.28 } }) });
  assert.equal(b.engine.box.x, b.engine.boxPlace(BOX.x));
  assert.equal(b.engine.snapshot().paper.x, 0.28);
  b.emit({ kind: 'scene-flush' });
  await flush();
  const report = b.reports().at(-1);
  assert.ok(report.dirty.includes('box'), 'the new field is persisted for B');
  assert.notEqual(report.snapshot.box.x, 0.75);
});

test('A to B with its own box restores B’s coordinates, including a clamped edge position', async () => {
  for (const x of [0.31, 1]) {
    const b = await switchFromA({ kind: 'scene', status: 'found', revision: 2, snapshot: saved({ box: { x } }) });
    assert.equal(b.engine.box.x, b.engine.boxPlace(x * b.engine.view.worldW));
    b.emit({ kind: 'scene-flush' });
    await flush();
    assert.notEqual(b.reports().at(-1).snapshot.box.x, 0.75);
  }
});

test('a failed B read does not initialize or write a replacement archive', async () => {
  const b = await switchFromA({ kind: 'scene', status: 'error', reason: 'unavailable' });
  assert.equal(b.host.mode, 'unsaved');
  assert.equal(b.engine.snapshot().box.x, 0.75, 'failure alone does not erase the previous visible scene');
  b.emit({ kind: 'scene-flush' });
  b.step(3);
  await flush();
  assert.equal(b.reports().length, b.before, 'no write is made under B without a successful read');
  assert.equal(b.engine.boxGrip(), null, 'an unread scene cannot offer a move it cannot keep');
});
