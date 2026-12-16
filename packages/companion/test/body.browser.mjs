import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AREA, give, openBody } from './body-browser-fixture.mjs';

const settle = page => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
/** A point on his body: the middle of his frame, a little below its centre (his chest in a front sit, his flank side on). */
const onHim = body => [body.x + body.width / 2, body.y + body.height * 0.62];

test('the built body page draws him on the floor of the work area, repaints only on change and keeps the lease', async () => {
  const { page, errors, sent, cat, region } = await openBody({ kind: 'scene', status: 'not_found' });
  try {
    assert.equal((await page.evaluate(() => window.__sent[0])).kind, 'scene.get', 'the scene is read before anything is reported');
    const { body, box } = await region();
    assert.equal(box, undefined, 'a Host that stores no box: his region is his own');
    const floor = AREA.height - body.y - body.height;
    assert.ok(floor >= 0 && floor <= 12, `he sits on the bottom edge of the work area (${floor} px above it)`);
    assert.ok(body.height >= 120 && body.height <= 190, `a standing height of about 150 px (${body.height})`);
    assert.deepEqual((await sent('body.anchor')).at(-1).rect, body, 'the panel anchors to his visible body');
    const pixels = await page.evaluate(({ body: r }) => {
      const context = document.getElementById('world').getContext('2d');
      const alpha = (x, y, w, h) => { let sum = 0; const data = context.getImageData(x, y, w, h).data; for (let i = 3; i < data.length; i += 4) sum += data[i]; return sum; };
      return { cat: alpha(r.x, r.y, r.width, r.height), sky: alpha(0, 0, 1440, 600) };
    }, { body });
    assert.ok(pixels.cat > 0, 'he is drawn');
    assert.equal(pixels.sky, 0, 'no room: everything above the floor is see-through');
    await page.waitForFunction(() => window.__sent.some(command => command.kind === 'scene.report'));
    assert.deepEqual((await sent('scene.report'))[0].dirty, ['pose', 'ball', 'paper', 'hat', 'activity', 'lastSolo']);

    const before = await page.evaluate(() => ({ draws: window.__draws, frames: window.__frames, renew: window.__sent.filter(c => c.kind === 'body.hit.renew').length }));
    await page.waitForTimeout(2000);
    const later = await page.evaluate(() => ({ draws: window.__draws, frames: window.__frames, renew: window.__sent.filter(c => c.kind === 'body.hit.renew').length }));
    assert.ok(later.renew - before.renew >= 3, 'the lease renews every 500 ms');
    assert.ok(later.frames - before.frames > 60, 'his clock runs');
    assert.ok(later.draws - before.draws <= (later.frames - before.frames) / 2, `repaints only when the picture changes (${later.draws - before.draws} of ${later.frames - before.frames} frames)`);

    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    const hidden = await page.evaluate(() => ({ draws: window.__draws, frames: window.__frames, cat: JSON.stringify(window.__xxCat()) }));
    await page.waitForTimeout(600);
    assert.deepEqual(await page.evaluate(() => ({ draws: window.__draws, frames: window.__frames, cat: JSON.stringify(window.__xxCat()) })), hidden,
      'hidden: his clock stops and nothing is drawn');

    await page.setViewportSize({ width: 1000, height: 600 });
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
      window.__emit({ kind: 'body-area', width: 1000, height: 600 });
    });
    await page.waitForFunction(() => window.__sent.filter(c => c.kind === 'body.hit').at(-1).rects.every(r => r.y + r.height <= 600));
    const moved = (await region()).body;
    assert.ok(moved.x >= 0 && moved.x + moved.width <= 1000 && 600 - moved.y - moved.height <= 12, `the new floor: ${JSON.stringify(moved)}`);
    assert.equal((await cat()).room.join('x'), '1000x600');

    for (const command of await page.evaluate(() => window.__sent)) assert.match(command.kind, /^(?:body|scene)\./u);
    assert.deepEqual(await page.evaluate(() => window.__violations), [], 'nothing breaks the static-surface policy');
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});

test('a short press on him calls the menu, a stroke along him does not, a press on empty space is the desktop\'s; so is a right-click beside him', async () => {
  const { page, errors, sent, cat, region } = await openBody({ kind: 'scene', status: 'not_found' });
  try {
    await page.evaluate(() => window.__emit({ kind: 'body-preferences', behaviorEnabled: false }));   // he stays where he is
    const { body } = await region();
    const [ex, ey] = [body.x - 260, 300];
    await page.mouse.move(ex, ey);
    await page.mouse.down();
    await page.mouse.move(ex - 120, ey + 40, { steps: 4 });
    await page.mouse.up();
    await page.mouse.click(ex, ey, { button: 'right' });
    await page.waitForTimeout(200);
    assert.deepEqual(await sent('body.menu'), [], 'not his: nothing is asked of the Host');

    await page.mouse.click(...onHim(body), { button: 'right' });
    await page.waitForFunction(() => window.__sent.filter(command => command.kind === 'body.menu').length === 1);

    const [x, y] = onHim((await region()).body);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 14, y, { steps: 2 });
    await page.mouse.move(x - 14, y, { steps: 3 });
    await page.mouse.up();
    await page.waitForTimeout(200);
    assert.equal((await sent('body.menu')).length, 1, 'a stroke along him is a stroke, never a call');

    await page.mouse.click(...onHim((await region()).body));
    await page.waitForFunction(() => window.__sent.filter(command => command.kind === 'body.menu').length === 2);
    assert.deepEqual((await sent('body.menu')).at(-1), { kind: 'body.menu' }, 'a quick click on him opens the ordinary menu');
    assert.equal((await cat()).behavior, false);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});

test('逗宪宪 in the real page: a paper ball rolls in and he goes after it; a paper plane flies in and he pins it or claps it out of the air; neither is kept as a plane', async t => {
  const { page, errors, sent, cat } = await openBody({ kind: 'scene', status: 'not_found' });
  try {
    await page.evaluate(() => {
      window.__clips = [];
      window.__seen = { ballFirst: null, flying: [], phases: [] };
      setInterval(() => {
        const c = window.__xxCat();
        if (c.ball && window.__seen.ballFirst === null) window.__seen.ballFirst = c.ball.x / c.room[0];
        if (c.plane) {
          if (c.plane.phase === 'fly') window.__seen.flying.push(c.plane.h);
          if (window.__seen.phases.at(-1) !== c.plane.phase) window.__seen.phases.push(c.plane.phase);
        }
      }, 15);
    });
    await give(page, 'ball');
    await page.waitForFunction(() => window.__clips.includes('ball-pounce'), null, { timeout: 30000 });
    const first = await page.evaluate(() => window.__seen.ballFirst);
    assert.ok(first < 0.08 || first > 0.92, `the ball rolls in from the edge of the screen (first seen at ${first.toFixed(2)} of its width)`);
    await page.waitForFunction(() => window.__sent.some(c => c.kind === 'scene.report' && c.snapshot.ball), null, { timeout: 20000 });

    await page.evaluate(() => { window.__clips = []; });
    await give(page, 'plane');
    // the low pass: he pounces as it touches down (or chases it on the floor); the high pass: he springs up and claps it
    // out of the air (leap-catch), or, missed, chases it on the floor. Which one is the page's own throw of the dice
    await page.waitForFunction(() => ((window.__seen.phases.includes('rest') && window.__clips.includes('ball-pounce'))
      || (window.__seen.phases.includes('held') && window.__clips.includes('leap-catch')))
      && /^plane:/u.test(window.__xxCat().play ?? '') === false, null, { timeout: 40000 });
    const seen = await page.evaluate(() => window.__seen);
    t.diagnostic(`plane: ${seen.phases.join(' > ')}`);
    if (seen.phases.includes('held')) assert.deepEqual(seen.phases.slice(0, 3), ['fly', 'held', 'caught'], `clapped out of the air, then pinned (${seen.phases.join(' > ')})`);
    else {   // pinned a breath before it touches down (fly > rest), or as it slides
      assert.equal(seen.phases[0], 'fly');
      assert.ok(['slide', 'rest'].includes(seen.phases[1]), `it flies in, then slides or is pinned (${seen.phases.join(' > ')})`);
    }
    const size = (await cat()).size;
    assert.ok(Math.max(...seen.flying) > size, `over his head (${Math.max(...seen.flying)} px up, he stands ${size})`);
    await page.evaluate(() => window.__emit({ kind: 'scene-flush' }));
    await page.waitForFunction(() => window.__sent.filter(c => c.kind === 'scene.report').length >= 2);
    for (const report of await sent('scene.report')) assert.equal(Object.hasOwn(report.snapshot, 'plane'), false, 'the Host keeps no plane');

    await page.evaluate(() => window.__emit({ kind: 'body-gift', gift: 'mouse' }));
    await settle(page);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});

test('reopened, he is as he was: in his pose where he sat, his ball and his sheet where they lay; an unreadable archive is never written', async () => {
  const snapshot = {
    schemaVersion: 1, pose: { hub: 'SS', facing: 'left', x: 0.3 }, ball: { x: 0.62, h: 0, ceil: false }, paper: { x: 0.18, side: 1, key: 'here' },
    hat: { askew: false }, activity: { kind: null, frame: 0 }, lastSolo: null,
  };
  const reopened = await openBody({ kind: 'scene', status: 'found', revision: 3, snapshot });
  try {
    const state = await reopened.cat();
    assert.equal(state.hub, 'SS', `in the side sit he was in (${state.clip})`);
    assert.equal(state.facing, -1);
    assert.ok(Math.abs(state.fx - 0.3 * AREA.width) <= 2, `where he sat (${state.fx})`);
    assert.ok(Math.abs(state.ball.x - 0.62 * AREA.width) <= 1, `the ball where it lay (${state.ball.x})`);
    assert.ok(Math.abs(state.paper - 0.18 * AREA.width) <= 1, `his sheet where it lay (${state.paper})`);
    await reopened.page.waitForTimeout(300);
    assert.equal((await reopened.sent('scene.report')).length, 0, 'a found scene is not written back by itself');
    assert.deepEqual(reopened.errors, []);
  } finally {
    await reopened.page.close();
  }

  const unsaved = await openBody({ kind: 'scene', status: 'error', reason: 'corrupt' });
  try {
    await unsaved.page.evaluate(() => { window.__clips = []; });
    await give(unsaved.page, 'ball');
    await unsaved.page.waitForFunction(() => window.__clips.includes('ball-pounce'), null, { timeout: 30000 });
    await unsaved.page.evaluate(() => window.__emit({ kind: 'scene-flush' }));
    await unsaved.page.waitForTimeout(1500);
    assert.equal((await unsaved.sent('scene.report')).length, 0, 'an unsaved body plays on but never reports');
    assert.deepEqual(unsaved.errors, []);
  } finally {
    await unsaved.page.close();
  }
});

test('body-area sizes him: the Host\'s standHeight grows and shrinks the drawn cat and his click region; an area without one keeps his size', async () => {
  const { page, errors, cat, region } = await openBody({ kind: 'scene', status: 'not_found' });
  try {
    await page.evaluate(() => window.__emit({ kind: 'body-preferences', behaviorEnabled: false }));
    assert.equal((await cat()).stand, 150, 'before the Host names a height he stands at the default');
    const small = await region();
    const k150 = (await cat()).k;
    await page.evaluate(() => window.__emit({ kind: 'body-area', width: 1440, height: 860, standHeight: 260 }));
    await settle(page);
    assert.equal((await cat()).stand, 260);
    const ratio = (await cat()).k / k150;
    assert.ok(Math.abs(ratio - 260 / 150) < 0.01, `his sprite grows with his height (×${ratio.toFixed(3)})`);
    const large = (await region()).body;
    assert.ok(large.height > small.body.height * 1.3, `and his click region with him (${small.body.height} → ${large.height})`);
    assert.ok(AREA.height - large.y - large.height <= 24, 'still standing on the floor');

    await page.setViewportSize({ width: 1200, height: 800 });
    await page.evaluate(() => window.__emit({ kind: 'body-area', width: 1200, height: 800 }));
    await settle(page);
    const kept = await cat();
    assert.deepEqual([kept.stand, kept.room.join('x')], [260, '1200x800'], 'a new work area without a height keeps the one he has');
    const moved = (await region()).body;
    assert.ok(moved.x >= 0 && moved.x + moved.width <= 1200 && moved.y + moved.height <= 800, JSON.stringify(moved));

    await page.evaluate(() => window.__emit({ kind: 'body-area', width: 1200, height: 800, standHeight: 90 }));
    await settle(page);
    assert.equal((await cat()).stand, 90, 'the smallest size setting makes him small');
    assert.ok((await region()).body.height < small.body.height, 'and his click region with him');
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});

test('autonomous activity off (body-preferences), sent after he settled in: he stays where he is and starts nothing, yet goes after a ball you give him', async () => {
  const { page, errors, cat } = await openBody({ kind: 'scene', status: 'not_found' });
  const OWN = /^(?:fs-to-ws|ss-to-ws|ws-|walk|fs-draft|ss-groom|sit-settle)/u;
  try {
    await page.evaluate(() => {
      window.__emit({ kind: 'body-preferences', behaviorEnabled: false });
      window.__clips = [];
      const x = window.__xxCat().fx;
      window.__xs = [x, x];
      setInterval(() => { const { fx } = window.__xxCat(); window.__xs = [Math.min(window.__xs[0], fx), Math.max(window.__xs[1], fx)]; }, 15);
    });
    await page.waitForTimeout(10000);
    const seen = await page.evaluate(() => ({ clips: window.__clips, xs: window.__xs, behavior: window.__xxCat().behavior }));
    assert.equal(seen.behavior, false);
    assert.ok(seen.xs[1] - seen.xs[0] <= 2, `he sits where he is (${seen.xs})`);
    assert.deepEqual(seen.clips.filter(clip => OWN.test(clip)), [], seen.clips.join(' > '));

    await page.evaluate(() => { window.__clips = []; });
    await give(page, 'ball');
    await page.waitForFunction(() => window.__clips.includes('ball-pounce'), null, { timeout: 30000 });
    await page.evaluate(() => window.__emit({ kind: 'body-preferences', behaviorEnabled: true }));
    assert.equal((await cat()).behavior, true, 'and back on');
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});

test('the paper ball in a real hand: a press on it takes it, a fling throws it, and he goes after it where it comes to rest', async () => {
  const snapshot = {
    schemaVersion: 1, pose: { hub: 'FS', facing: 'right', x: 0.3 }, ball: { x: 0.45, h: 0, ceil: false }, paper: null,
    hat: { askew: false }, activity: { kind: null, frame: 0 }, lastSolo: null,
  };
  const { page, errors, sent, cat } = await openBody({ kind: 'scene', status: 'found', revision: 2, snapshot });
  try {
    await page.evaluate(() => { window.__emit({ kind: 'body-preferences', behaviorEnabled: false }); window.__clips = []; });
    const rects = (await sent('body.hit')).at(-1).rects;
    assert.equal(rects.length, 2, 'his region and his ball');
    const ball = rects[1], [x, y] = [ball.x + ball.width / 2, ball.y + ball.height / 2];
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 20, y - 120, { steps: 3 });
    assert.equal((await cat()).ball.held, true, 'in the hand');
    await page.mouse.move(x + 260, y - 320, { steps: 3 });
    await page.mouse.up();
    // out of the hand and on its way (in the air, or already down and rolling on a slow machine)
    await page.waitForFunction(() => { const b = window.__xxCat().ball; return !b.held && (b.air || b.h > 0 || b.v > 0); }, null, { timeout: 10000 });
    await page.waitForFunction(() => window.__clips.includes('ball-pounce'), null, { timeout: 30000 });
    await page.waitForFunction(() => window.__sent.some(c => c.kind === 'scene.report' && c.dirty.includes('ball')), null, { timeout: 20000 });
    assert.equal((await sent('body.menu')).length, 0, 'a throw is never a call');
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});
