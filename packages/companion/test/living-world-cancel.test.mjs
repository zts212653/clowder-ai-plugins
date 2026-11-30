// The same mount and event path as the package body: cancellation never drops a half-moved box.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { body, flush } from './living-world-mount-fixture.mjs';
import { saved } from './living-world-fixture.mjs';

async function drag() {
  const b = await body([{ kind: 'scene', status: 'found', revision: 2, snapshot: saved({ box: { x: 0.23 } }) }]);
  const grip = b.engine.boxGrip();
  assert.ok(grip);
  const x = grip.x + grip.width / 2, y = grip.y + grip.height / 2;
  const beforeX = b.engine.box.x;
  const reportsBefore = b.reports().length;
  const drops = b.engine.box.drops;
  b.pointer('pointerdown', x, y);
  assert.equal(b.engine.box.held, true);
  b.pointer('pointermove', x + 240, y - 100);
  assert.ok(b.engine.box.x > beforeX);
  assert.equal(b.engine.snapshot().box.x, 0.23, 'the position in the hand is not saved');
  return { ...b, x, y, beforeX, reportsBefore, drops };
}

for (const event of ['pointercancel', 'lostpointercapture', 'hidden', 'scene-lost', 'another-press']) {
  test(`${event} returns the box to the press position; a later pointerup cannot commit the cancelled move`, async () => {
    const b = await drag();
    if (event === 'hidden') b.visibility('hidden');
    else if (event === 'scene-lost') b.seam.world.onSceneLost();
    else if (event === 'another-press') b.pointer('pointerdown', 10, 10);
    else b.pointer(event, b.x + 240, b.y - 100);
    assert.equal(b.engine.box.held, false);
    assert.equal(b.engine.box.x, b.beforeX);
    assert.equal(b.engine.ptr.down, false);
    b.pointer('pointerup', b.x + 240, b.y - 100);
    if (event === 'hidden') b.visibility('visible');
    b.step(2);
    await flush();
    assert.equal(b.engine.box.drops, b.drops, 'cancellation is not a semantic drop');
    assert.equal(b.reports().slice(b.reportsBefore).some(r => r.dirty.includes('box')), false);
  });
}

test('normal pointerup outside the grip saves the new position; subsequent capture loss does not undo it', async () => {
  const b = await drag();
  const placed = b.engine.box.x;
  b.pointer('pointerup', b.x + 240, b.y - 100);
  b.pointer('lostpointercapture', b.x + 240, b.y - 100);
  b.step(2);
  await flush();
  assert.equal(b.engine.box.x, placed);
  assert.equal(b.engine.box.drops, b.drops + 1);
  const report = b.reports().slice(b.reportsBefore).find(r => r.dirty.includes('box'));
  assert.ok(report, 'a real release is still persisted');
  assert.equal(report.snapshot.box.x, b.engine.snapshot().box.x);
});

for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) {
  test(`the old pointer's late ${event} cannot finish the replacement pointer's box drag`, async () => {
    const b = await drag(); // pointer 1 is still down
    b.pointer('pointerdown', b.x, b.y, 2);
    assert.equal(b.engine.box.held, true, 'the replacement pointer took the restored box');
    b.pointer('pointermove', b.x + 120, b.y - 60, 2);
    const placed = b.engine.box.x;
    b.pointer('pointermove', b.x + 400, b.y, 1);
    assert.equal(b.engine.box.x, placed, 'an older pointer cannot move the new hand');
    b.pointer(event, b.x + 400, b.y, 1);
    b.step(2);
    await flush();
    assert.equal(b.engine.box.held, true);
    assert.equal(b.engine.box.drops, b.drops);
    assert.equal(b.reports().slice(b.reportsBefore).some(r => r.dirty.includes('box')), false);
    b.pointer('pointerup', b.x + 120, b.y - 60, 2);
    b.step(2);
    await flush();
    assert.equal(b.engine.box.held, false);
    assert.equal(b.engine.box.x, placed);
    assert.equal(b.engine.box.drops, b.drops + 1);
    assert.equal(b.reports().at(-1).snapshot.box.x, b.engine.snapshot().box.x);
  });
}
