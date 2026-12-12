import assert from 'node:assert/strict';
import test from 'node:test';
import { startSuperagent } from '../src/runtime.js';
import { inboxSchema } from '../src/state.js';
import { event, fixture } from './fixture.js';

test('a failed old judgment is retained without blocking a new conversation event or retrying it automatically', async () => {
  const f = fixture();
  await f.seed();
  await f.host.storage.set('inbox:old-failure', { delivery: event('old-failure'), phase: 'failed', receivedAt: 1 });
  await f.host.storage.set('queue', { inbox: ['old-failure'] });
  const runtime = await startSuperagent(f.host);
  await runtime.actions['superagent.observe'](event('new-completion', 'source-b', '导出修复已经完成。'));
  await runtime.actions['superagent.tick']({});
  const wakes = [...f.sent.values()].filter((item) => item.wake);
  assert.equal(wakes.length, 1);
  assert.match(JSON.stringify(wakes[0].payload), /new-completion/);
  assert.equal(inboxSchema.parse(f.rows.get('inbox:old-failure')?.value).phase, 'failed');
  assert.equal(inboxSchema.parse(f.rows.get('inbox:old-failure')?.value).attempt, 0);
  await runtime.stop({ reason: 'test' });
});

test('pausing intake does not run patrol, create work or wake a member', async () => {
  const f = fixture();
  await f.seed({ ...f.preferences, enabled: false, started: true });
  f.host.tasks.list = async () => { throw new Error('paused code must not read tasks'); };
  const runtime = await startSuperagent(f.host);
  await runtime.actions['superagent.tick']({});
  assert.equal(f.tasks.size, 0);
  assert.equal([...f.sent.values()].filter((message) => message.wake).length, 0);
  await runtime.stop({ reason: 'test' });
});
