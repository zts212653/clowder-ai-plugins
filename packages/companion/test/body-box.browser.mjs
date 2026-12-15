import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AREA, give, openBody } from './body-browser-fixture.mjs';
import { saved } from './living-world-fixture.mjs';

test('two real touch pointers: releasing the old hand leaves the replacement hand dragging until its own release', async () => {
  const { page, sent, cat, errors } = await openBody({ kind: 'scene', status: 'found', revision: 1, snapshot: saved({ box: { x: 0.2 }, ball: null }) }, AREA, { hasTouch: true });
  try {
    await page.evaluate(({ width, height }) => {
      window.__emit({ kind: 'body-preferences', behaviorEnabled: false });
      window.__emit({ kind: 'body-area', width, height, sceneFields: ['box'] });
      window.__pointers = [];
      const canvas = document.getElementById('world');
      for (const type of ['pointerdown', 'pointermove', 'pointerup', 'lostpointercapture']) canvas.addEventListener(type, e => {
        window.__pointers.push({ type, id: e.pointerId, x: e.clientX, trusted: e.isTrusted });
      });
    }, AREA);
    await page.waitForFunction(() => window.__sent.filter(c => c.kind === 'body.hit').at(-1)?.rects.length === 2);
    const grip = (await sent('body.hit')).at(-1).rects[1];
    const x = grip.x + grip.width / 2, y = grip.y + grip.height / 2;
    const cdp = await page.context().newCDPSession(page);
    const point = (id, at) => ({ id, x: at, y });
    const send = (type, touchPoints) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints });
    await send('touchStart', [point(1, x)]);
    await send('touchMove', [point(1, x + 20)]);
    await send('touchStart', [point(1, x + 20), point(2, x + 40)]);
    await send('touchMove', [point(1, x + 20), point(2, x + 100)]);
    await page.waitForFunction(at => {
      const second = window.__pointers.filter(e => e.type === 'pointerdown')[1];
      return second && window.__pointers.some(e => e.type === 'pointermove' && e.id === second.id && Math.abs(e.x - at) < 1);
    }, x + 100);
    const before = (await cat()).box;
    assert.equal(before.held, true);
    const reportCount = (await sent('scene.report')).length;
    await send('touchEnd', [point(1, x + 20)]); // CDP lists the touch being released, not the surviving touch.
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    const events = await page.evaluate(() => window.__pointers);
    const first = events.find(event => event.type === 'pointerdown');
    assert.ok(events.some(event => event.type === 'pointerup' && event.id === first.id && event.trusted));
    assert.equal((await cat()).box.held, true);
    assert.equal((await cat()).box.x, before.x);
    assert.equal((await sent('scene.report')).slice(reportCount).some(c => c.dirty.includes('box')), false);
    await send('touchEnd', []);
    await page.waitForFunction(() => !window.__xxCat().box.held && window.__sent.some(c => c.kind === 'scene.report' && c.dirty.includes('box')));
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

for (const end of ['pointercancel', 'lostpointercapture', 'hidden']) {
  test(`a real captured box drag ending with ${end} returns to its saved place without writing the candidate`, async () => {
    const { page, sent, cat, errors } = await openBody({ kind: 'scene', status: 'found', revision: 1, snapshot: saved({ box: { x: 0.2 }, ball: null }) });
    try {
      await page.evaluate(({ width, height }) => {
        window.__emit({ kind: 'body-preferences', behaviorEnabled: false });
        window.__emit({ kind: 'body-area', width, height, sceneFields: ['box'] });
        document.getElementById('world').addEventListener('pointerdown', e => { window.__pressedId = e.pointerId; });
      }, AREA);
      await page.waitForFunction(() => window.__sent.filter(c => c.kind === 'body.hit').at(-1)?.rects.length === 2);
      const grip = (await sent('body.hit')).at(-1).rects[1];
      const x = grip.x + grip.width / 2, y = grip.y + grip.height / 2;
      const before = (await cat()).box.x, reportCount = (await sent('scene.report')).length;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 220, y - 90, { steps: 4 });
      assert.equal((await cat()).box.held, true);
      assert.ok((await cat()).box.x > before);
      await page.evaluate(kind => {
        const canvas = document.getElementById('world');
        if (kind === 'pointercancel') canvas.dispatchEvent(new PointerEvent('pointercancel', { pointerId: window.__pressedId }));
        else if (kind === 'lostpointercapture') canvas.releasePointerCapture(window.__pressedId);
        else {
          Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
          document.dispatchEvent(new Event('visibilitychange'));
        }
      }, end);
      if (end === 'lostpointercapture') await page.mouse.move(x + 221, y - 90); // process the pending native capture change
      await page.waitForFunction(() => !window.__xxCat().box.held);
      await page.mouse.up();
      if (end === 'hidden') await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
      assert.equal((await cat()).box.x, before);
      assert.equal((await sent('scene.report')).slice(reportCount).some(c => c.dirty.includes('box')), false);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });
}

test('a Host that stores the box: it joins the click region, a drag moves it and the drop is reported; with an unreadable scene it stays out', async () => {
  // he sits at 0.7, his box at 0.2 (a scene that has one: there is none until a scene or you bring one, and one you just
  // brought he sits on, where it does not move)
  const kept = await openBody({ kind: 'scene', status: 'found', revision: 1, snapshot: saved({ pose: { hub: 'FS', facing: 'left', x: 0.7 }, box: { x: 0.2 }, ball: null }) });
  try {
    await kept.page.evaluate(({ width, height }) => {
      window.__emit({ kind: 'body-preferences', behaviorEnabled: false });
      window.__emit({ kind: 'body-area', width, height, sceneFields: ['box'] });
    }, AREA);
    await kept.page.waitForFunction(() => window.__sent.some(command => command.kind === 'body.hit' && command.rects.length === 2));
    const before = (await kept.cat()).box.x;
    const box = (await kept.sent('body.hit')).at(-1).rects[1];
    const [x, y] = [box.x + box.width / 2, box.y + box.height * 0.6];
    await kept.page.mouse.move(x, y);
    await kept.page.mouse.down();
    await kept.page.mouse.move(x + 300, y, { steps: 6 });
    await kept.page.mouse.up();
    await kept.page.waitForFunction(() => window.__sent.some(command => command.kind === 'scene.report' && command.dirty.includes('box')));
    const report = (await kept.sent('scene.report')).findLast(command => command.dirty.includes('box'));
    assert.ok((await kept.cat()).box.x > before, 'moved to the right');
    assert.ok(report.snapshot.box.x > 0 && report.snapshot.box.x < 1);
    assert.deepEqual(kept.errors, []);
  } finally {
    await kept.page.close();
  }
  const unread = await openBody({ kind: 'scene', status: 'error', reason: 'unavailable' });
  try {
    await unread.page.evaluate(({ width, height }) => window.__emit({ kind: 'body-area', width, height, sceneFields: ['box'] }), AREA);
    await give(unread.page, 'box');
    await unread.page.waitForFunction(() => window.__xxCat().box !== null);
    await unread.page.waitForTimeout(800);
    assert.equal((await unread.sent('body.hit')).at(-1).rects.length, 1, 'unsaved: the box is never offered (Terra #267 P1)');
    assert.equal((await unread.sent('scene.report')).some(command => command.dirty.includes('box')), false);
  } finally {
    await unread.page.close();
  }
});

test('a big cat on a small screen (1024x640, standHeight 250): the box offers a band along its rim; a real drag on it moves the box and is reported', async () => {
  const small = { width: 1024, height: 640 };
  const { page, errors, sent, cat } = await openBody({ kind: 'scene', status: 'found', revision: 1, snapshot: saved({ pose: { hub: 'FS', facing: 'left', x: 0.75 }, box: { x: 0.25 }, ball: null }) }, small);
  try {
    await page.evaluate(({ width, height }) => {
      window.__emit({ kind: 'body-preferences', behaviorEnabled: false });
      window.__emit({ kind: 'body-area', width, height, standHeight: 250, sceneFields: ['box'] });
    }, small);
    await page.waitForFunction(() => window.__xxCat().stand === 250 && window.__sent.some(command => command.kind === 'body.hit' && command.rects.length === 2));
    const rects = (await sent('body.hit')).at(-1).rects;
    const band = rects[1];
    assert.ok(band.height >= 12 && band.height <= 32, `a band along the rim, not the whole box (${JSON.stringify(band)})`);
    assert.ok(band.width >= 300, 'the whole width of the box');
    const share = rects.reduce((sum, rect) => sum + rect.width * rect.height, 0) / (small.width * small.height);
    assert.ok(share <= 0.14, `the region sent: ${(share * 100).toFixed(2)}%`);
    const before = (await cat()).box.x;
    const [x, y] = [band.x + band.width / 2, band.y + band.height / 2];
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 300, y, { steps: 6 });   // released well past where the band was
    await page.mouse.up();
    await page.waitForFunction(() => window.__sent.some(command => command.kind === 'scene.report' && command.dirty.includes('box')));
    const report = (await sent('scene.report')).findLast(command => command.dirty.includes('box'));
    const after = await cat();
    assert.ok(after.box.x > before && !after.box.held, `moved to the right and let go (${before} → ${after.box.x})`);
    assert.ok(Math.abs(report.snapshot.box.x - after.box.x / after.room[0]) < 1e-3, 'the reported place is where it stands');
    await page.waitForFunction(x0 => window.__sent.filter(command => command.kind === 'body.hit').at(-1).rects[1]?.x > x0, band.x);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});
