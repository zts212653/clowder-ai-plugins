// What a kept scene left unfinished (Terra #339; F336 Phase C, the card's contract): the beret askew, a draft or a groom
// stays until he really takes it up, across flushes before he starts and while it waits; a groom or a draft cut short in
// the session (a toy, your hand) is his to go back to for the card's two minutes, and is saved meanwhile. World.mjs mounted
// on the real host client, as in living-world-mount.test.mjs.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { saved, until as runUntil, world } from './living-world-fixture.mjs';
import { body, flush } from './living-world-mount-fixture.mjs';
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

// the card engine's own snapshots (alpha.43, 02b49095: restored with a draft, run 300 ms, snapshot()): it kept only the
// sheet's centre, and by the left wall he studied it facing left (fs-draft-L, paperSide -1)
const CARD_DRAFT = {
  'left wall': { pose: { hub: 'FS', facing: 'left', x: 0.1099 }, ball: { x: 0.5, h: 0.0212, ceil: false }, paper: { x: 0.08 }, activity: { kind: 'draft', frame: 7 }, lastSolo: null },
  'right wall': { pose: { hub: 'FS', facing: 'right', x: 0.8901 }, ball: { x: 0.5, h: 0.0212, ceil: false }, paper: { x: 0.92 }, activity: { kind: 'draft', frame: 7 }, lastSolo: null },
  // saved mid-chase, past the sheet (Terra #339 r3, alpha.43 with a real hand: he studied it by the left wall, the ball
  // thrown left, he ran after it): alpha.43 itself sits him on its far side again, facing left, and goes on with fs-draft-L
  'left wall, saved chasing a ball past it': { pose: { hub: 'FS', facing: 'left', x: 0.0884 }, ball: { x: 0.035, h: 0, ceil: false }, paper: { x: 0.09 }, activity: { kind: 'draft', frame: 0 }, lastSolo: null },
  // its mirror (alpha.43 sits him at 0.8801 facing right and goes on with fs-draft)
  'right wall, saved chasing a ball past it': { pose: { hub: 'FS', facing: 'right', x: 0.9116 }, ball: { x: 0.965, h: 0, ceil: false }, paper: { x: 0.91 }, activity: { kind: 'draft', frame: 0 }, lastSolo: null },
};
async function until(b, frames, ok) { for (let n = 0; n < frames; n++) { if (ok(b.brain.info())) return true; b.step(1); } return ok(b.brain.info()); }

for (const [end, snap] of Object.entries(CARD_DRAFT)) {
  test(`a card scene with a draft, ${end}: he studies the sheet again, facing it, and the draft is saved till then`, async () => {
    const b = await body([{ kind: 'scene', status: 'found', revision: 5, snapshot: saved(snap) }], { holdAtlases: true });
    await flush();
    b.emit({ kind: 'scene-flush' });
    await flush();
    assert.deepEqual(b.reports().at(-1).snapshot.activity, snap.activity);
    assert.deepEqual(untouched(b.reports().at(-1)), []);
    b.loadAtlases();
    await flush();
    assert.ok(await until(b, 200, i => i.clip === 'fs-draft'), 'he takes his draft up again (Terra: by the left wall it was dropped as out of reach)');
    assert.equal(b.brain.info().facing, snap.pose.facing === 'left' ? -1 : 1, 'facing his sheet, as on the card');
    const [x0, x1] = b.brain.info().sheet;
    assert.ok(Math.abs((x0 + x1) / 2 / 1440 - snap.paper.x) < 0.002, 'the sheet where it lay');
    b.emit({ kind: 'scene-flush' });
    await flush();
    assert.equal(b.reports().at(-1).snapshot.activity.kind, 'draft', 'and saved as the draft he is at');
  });
}

// cut short by a toy, then saved and reopened (Terra #339: the snapshot lost it; AC-A4/A5: he goes back to it)
for (const [kind, clip, extra] of [['groom', 'ss-groom', { paper: null }], ['draft', 'fs-draft', { paper: { x: 0.56 } }]]) {
  test(`a kept ${kind} taken up, then cut short by the ball: saved as put off, and after a reopen he takes it up again`, async () => {
    const b = await body([unfinished({ ...extra, activity: { kind, frame: 12 }, lastSolo: kind })]);
    assert.ok(await until(b, 300, i => i.clip === clip), `he takes the ${kind} up`);
    b.emit({ kind: 'body-gift', gift: 'ball' });
    assert.ok(await until(b, 300, i => i.clip !== clip), 'and leaves it for the ball');
    b.emit({ kind: 'scene-flush' });
    await flush();
    const kept = b.reports().at(-1).snapshot;
    assert.equal(kept.activity.kind, kind, `put off, not lost (${JSON.stringify(kept.activity)})`);
    const again = await body([{ kind: 'scene', status: 'found', revision: 6, snapshot: kept }]);
    assert.ok(await until(again, 600, i => i.clip === clip), `reopened, he goes back to the ${kind}`);
  });
}

test('the watch writes it by itself: a kept groom taken up and done is reported without a flush', async () => {
  const b = await body([unfinished({ paper: null, activity: { kind: 'groom', frame: 12 }, lastSolo: 'groom' })]);
  assert.ok(await until(b, 300, i => i.clip === 'ss-groom'));
  assert.ok(await until(b, 1500, i => i.clip !== 'ss-groom'), 'the groom done');
  b.step(4);
  await flush();
  const last = b.reports().at(-1);
  assert.ok(last, 'a report came by itself');
  assert.deepEqual(last.snapshot.activity, { kind: null, frame: 0 }, 'nothing left over, written without waiting for a flush');
  assert.equal(last.snapshot.lastSolo, 'groom');
});

// the same, on the engine: what waits keeps its own sheet (Terra #339: during the play a new sheet was laid elsewhere and
// studied instead), and your hand only puts a groom off
test('a draft that waits while he plays: no new sheet anywhere; after the play he goes back to his own sheet and studies it', () => {
  const w = world({ seed: 7 });
  w.engine.restoreScene(saved({ pose: { hub: 'FS', facing: 'right', x: 0.5 }, paper: { x: 0.56 }, ball: null, hat: { askew: true }, activity: { kind: 'draft', frame: 12 }, lastSolo: 'draft' }));
  w.run(500);
  w.engine.give('ball');
  const sheet = w.engine.snapshot().paper.x;
  let moved = 0, lost = 0;
  const drafted = runUntil(w, 90000, i => {
    const sn = w.engine.snapshot();
    moved = Math.max(moved, Math.abs(sn.paper.x - sheet));
    if (sn.activity.kind !== 'draft') lost++;
    return i.clip === 'fs-draft';
  });
  assert.ok(drafted, 'he went back to it');
  assert.ok(moved < 0.03, `his own sheet, where it lay (moved ${moved.toFixed(4)} of the floor at most)`);
  assert.equal(lost, 0, 'saved as waiting the whole time');
  assert.equal(w.brain.info().facing, w.engine.snapshot().paper.side, 'facing it');
});

test('a kept groom taken up, then your hand on him: he leans into it, the groom saved as put off, and he grooms again after', () => {
  const w = world({ seed: 7 });
  w.engine.restoreScene(saved({ pose: { hub: 'SS', facing: 'right', x: 0.5 }, paper: null, ball: null, activity: { kind: 'groom', frame: 12 }, lastSolo: 'groom' }));
  assert.ok(runUntil(w, 5000, i => i.clip === 'ss-groom'));
  const r = w.engine.anchorRect();
  w.engine.pointerDown(r.x + r.width / 2, r.y + r.height * 0.6);
  assert.ok(runUntil(w, 4000, i => i.react === 'pet'), 'he leans into your hand');
  assert.equal(w.engine.snapshot().activity.kind, 'groom', 'the groom put off, not lost');
  w.engine.pointerUp();
  assert.ok(runUntil(w, 20000, i => i.clip === 'ss-groom'), 'and he grooms again');
});

// the system's reduced motion switched on and off while he runs (world.mjs reads it every frame; Terra #339 r3): what he
// was at is saved as waiting, and once it is off again he goes back to it
for (const [kind, clip, extra] of [['groom', 'ss-groom', { pose: { hub: 'SS', facing: 'right', x: 0.5 }, paper: null }], ['draft', 'fs-draft', { pose: { hub: 'FS', facing: 'right', x: 0.5 }, paper: { x: 0.56 } }]]) {
  test(`reduced motion switched on during a ${kind}: saved as waiting, not cleared; switched off, he takes it up again`, () => {
    let still = false;
    const w = world({ seed: 7, reducedMotion: () => still });
    w.engine.restoreScene(saved({ ...extra, ball: null, activity: { kind, frame: 12 }, lastSolo: kind }));
    assert.ok(runUntil(w, 5000, i => i.clip === clip), `he is at the ${kind}`);
    still = true;
    w.run(2000);
    assert.notEqual(w.brain.info().clip, clip, 'held still');
    assert.equal(w.engine.snapshot().activity.kind, kind, 'saved as waiting');
    still = false;
    assert.ok(runUntil(w, 20000, i => i.clip === clip), `motion back: he goes on with the ${kind}`);
  });
}
