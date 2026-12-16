// The owner's 自主活动 setting (body-preferences behaviorEnabled), for the director: on, he lives his own life (walks,
// trips up the wall, his sheet, grooming, daydreams); off, he starts nothing by himself, yet still answers your hand and
// what you give him; the setting is the owner's, never part of the scene.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { saved, until, world } from './living-world-fixture.mjs';

function alone(on, seed = 5) {
  const w = world({ seed });
  w.engine.restoreScene(saved({ pose: { hub: 'FS', facing: 'right', x: 0.4 }, ball: null, paper: null }));
  w.engine.setBehaviorEnabled(on);
  w.run(500);
  return w;
}
const life = m => m.walks.length + m.climbs.length + m.drafts.length + m.extras.length + m.jumps.length;

test('on (the default until the Host says otherwise): left alone for two minutes he sets off by himself', () => {
  const w = alone(true);
  const before = life(w.brain.motion());
  w.run(120000);
  assert.ok(life(w.brain.motion()) > before, 'he walked, climbed, studied or groomed');
});

test('off: two minutes alone and he starts nothing by himself; he stays where he is; the scene does not carry the setting', () => {
  const w = alone(false);
  const x = w.brain.info().fx, before = w.brain.motion();
  w.run(120000);
  const after = w.brain.motion();
  assert.equal(after.walks.length, before.walks.length, 'no walks');
  assert.equal(after.climbs.length, before.climbs.length, 'no trips up the wall');
  assert.equal(after.drafts.length, before.drafts.length, 'no sheet of his own');
  assert.ok(Math.abs(w.brain.info().fx - x) < 2, 'where he was');
  assert.doesNotMatch(JSON.stringify(w.engine.snapshot()), /behavio/i);
});

test('off: he still answers your hand', () => {
  const w = alone(false);
  const r = w.engine.anchorRect();
  w.engine.pointerDown(r.x + r.width / 2, r.y + r.height * 0.6);
  assert.ok(until(w, 2000, i => i.react === 'pet'), 'held, he leans into your hand');
  w.engine.pointerUp();
});

test('turned back on, his own life resumes', () => {
  const w = alone(false);
  w.run(30000);
  const before = life(w.brain.motion());
  w.engine.setBehaviorEnabled(true);
  w.run(120000);
  assert.ok(life(w.brain.motion()) > before);
});

test('turned off after he has settled in: a sheet or a groom he had in mind is dropped too', () => {
  for (const [what, plan] of [['sheet', w => w.brain.draftNext(true)], ['groom', w => w.brain.extrasNext({ groom: true, ball: false, settle: false })]]) {
    for (const seed of [1, 2, 3, 4]) {
      const w = world({ seed });
      plan(w);
      w.run(600);   // on: he arrives at his first resting place and makes up his mind what this stint holds
      assert.equal(w.brain.S.idle?.arrived, true, `${what} ${seed}: arrived`);
      w.engine.setBehaviorEnabled(false);
      const before = w.brain.motion(), x = w.brain.info().fx;
      w.run(120000);
      const after = w.brain.motion();
      assert.equal(after.drafts.length, before.drafts.length, `${what} ${seed}: no sheet of his own`);
      assert.deepEqual(after.extras.slice(before.extras.length), [], `${what} ${seed}: no grooming of his own`);
      assert.ok(Math.abs(w.brain.info().fx - x) < 2, `${what} ${seed}: where he was`);
    }
  }
});
