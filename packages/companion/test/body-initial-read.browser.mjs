import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AREA, openBody } from './body-browser-fixture.mjs';

for (const held of [true, false]) {
  test(`a delayed first empty read keeps a ball already ${held ? 'held' : 'thrown'} in the new body`, async () => {
    const { page, cat, region, errors } = await openBody(undefined, AREA, { deferRead: true });
    try {
      await page.evaluate(() => window.__emit({ kind: 'body-preferences', behaviorEnabled: false }));
      const { ball, center } = await region();
      const [x, y] = center(ball);
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x - 180, y - 80, { steps: 5 });
      await page.waitForFunction(() => window.__xxCat().ball.held);
      if (!held) await page.mouse.up();
      // Finish the pending read and inspect its first report in the same browser task: no physics frame can
      // move a thrown ball between the before/after measurements.
      const result = await page.evaluate(async () => {
        const before = window.__xxCat();
        window.__finishRead({ kind: 'scene', status: 'not_found' });
        for (let turn = 0; turn < 20 && !window.__sent.some(c => c.kind === 'scene.report'); turn++) await Promise.resolve();
        return { before, after: window.__xxCat(), report: window.__sent.find(c => c.kind === 'scene.report') };
      });
      assert.notEqual(result.before.ball.x / result.before.worldW, 0.78, 'the user moved the ball');
      assert.equal(result.after.ball.held, held);
      assert.equal(result.after.ball.fresh, !held);
      assert.equal(result.after.ball.x, result.before.ball.x);
      assert.equal(result.after.ball.h, result.before.ball.h);
      assert.ok(Math.abs(result.report.snapshot.ball.x - result.before.ball.x / result.before.worldW) < 0.001);
      if (held) {
        await page.mouse.up();
        assert.equal((await cat()).ball.held, false, 'the original press still owns its release');
        assert.equal((await cat()).ball.fresh, true);
      }
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  });
}
