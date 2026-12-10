import assert from 'node:assert/strict';
import test from 'node:test';
import type { PluginActionContext } from '@clowder-ai/plugin-sdk';
import { openMemoryStorage } from '../dist/open-memory-storage.js';
import { createEvidenceRebuild } from '../dist/operations/evidence-rebuild-jobs.js';
import type { MemoryHostPorts } from '../src/host-port.js';

test('private rebuild keeps one admitted task and resumes it after abort', async (t) => {
  const storage = await openMemoryStorage({
    memoryDatabase: { canonicalPath: ':memory:', storageFormat: 1, allowProvision: true },
    memoryData: { dataDir: '', eventDbPath: ':memory:' },
  } as MemoryHostPorts);
  t.after(() => storage.close());

  const actor = {
    catId: 'user',
    userId: 'owner',
    ownerAuthProvenance: 'strict',
    assertCurrent: async () => undefined,
  } as PluginActionContext;
  const triggers: string[] = [];
  const schedules = {
    triggerOwn: async ({ contributionId }: { contributionId: string }) => { triggers.push(contributionId); },
  };
  const interrupted = new AbortController();
  let runs = 0;
  const source = createEvidenceRebuild(storage, 'owner', schedules, async (_current, report) => {
    await report('thread-summaries', 40);
    if (++runs === 1) interrupted.abort();
    return { docsIndexed: 5, docsSkipped: 2 };
  });

  const start = { operation: 'index.rebuild.start', input: {} };
  await assert.rejects(source.dispatch(start, { ...actor, userId: 'another-user' }), /owner_required/u);
  const queued = await source.dispatch(start, actor);
  assert.ok(queued && 'taskId' in queued && queued.taskId);
  const read = { operation: 'index.rebuild.read', input: { taskId: queued.taskId } };
  assert.deepEqual(await source.dispatch(start, actor), { status: 409, error: 'Rebuild already running' });
  assert.deepEqual(triggers, ['evidence-rebuild']);
  await assert.rejects(source.run(interrupted.signal, actor.assertCurrent), { name: 'AbortError' });
  const pending = await source.dispatch(read, actor);
  assert.ok(pending && 'phase' in pending);
  assert.equal(pending.phase, 'thread-summaries');
  await source.run(new AbortController().signal, actor.assertCurrent);
  const done = await source.dispatch(read, actor);
  assert.ok(done && 'phase' in done);
  assert.equal(done.id, pending.id);
  assert.equal(done.startedAt, pending.startedAt);
  assert.equal(done.status, 'done');
  assert.equal(done.result?.docsIndexed, 5);
  assert.equal(done.result?.docsSkipped, 2);
});
