import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AREA, give, openBody } from './body-browser-fixture.mjs';

test('a toy given while the first read is still on its way stays in the new body, and the first report keeps it', async () => {
  const { page, errors } = await openBody(undefined, AREA, { deferRead: true });
  try {
    await give(page, 'ball');
    await page.waitForFunction(() => window.__xxCat().ball && window.__xxCat().ball.v === 0, null, { timeout: 15000 });
    // Finish the pending read and inspect its first report in the same browser task: no frame can move the ball between
    // the before/after measurements.
    const result = await page.evaluate(async () => {
      const before = window.__xxCat();
      window.__finishRead({ kind: 'scene', status: 'not_found' });
      for (let turn = 0; turn < 20 && !window.__sent.some(c => c.kind === 'scene.report'); turn++) await Promise.resolve();
      return { before, after: window.__xxCat(), report: window.__sent.find(c => c.kind === 'scene.report') };
    });
    assert.equal(result.after.ball.x, result.before.ball.x, 'the ball lies where it came to rest');
    assert.ok(Math.abs(result.report.snapshot.ball.x - result.before.ball.x / AREA.width) < 0.001, 'and the first scene saved says so');
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});

test('a press on him held while the first read lands still owns its release: a quick click calls the menu', async () => {
  const { page, sent, region, errors } = await openBody(undefined, AREA, { deferRead: true });
  try {
    await page.evaluate(() => window.__emit({ kind: 'body-preferences', behaviorEnabled: false }));
    const { body } = await region();
    await page.mouse.move(body.x + body.width / 2, body.y + body.height * 0.62);
    await page.mouse.down();
    await page.evaluate(() => window.__finishRead({ kind: 'scene', status: 'not_found' }));
    await page.mouse.up();
    await page.waitForFunction(() => window.__sent.some(c => c.kind === 'body.menu'));
    assert.equal((await sent('body.menu')).length, 1);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
});
