import assert from 'node:assert/strict';
import test from 'node:test';
import { startSuperagent } from '../src/runtime.js';
import { inboxSchema, readPreferences } from '../src/state.js';
import { event, fixture } from './fixture.js';

test('old scope is visible for explicit import without configuring or invoking anything', async () => {
  const f = fixture();
  f.config.clear();
  const old = { ...f.preferences, started: true, coordinatorId: 'coordinator', workerIds: ['worker'], threadIds: ['source-a'] };
  await f.host.storage.set('preferences', old);
  const runtime = await startSuperagent(f.host);
  const owner = { kind: 'owner-operation' as const, userId: 'owner', pluginInstanceId: f.host.pluginInstanceId,
    operationKey: 'previousScope', actionId: 'show', requestId: 'show-old', signal: new AbortController().signal, assertCurrent: async () => {} };
  try {
    assert.equal((await readPreferences(f.host)).coordinatorId, undefined);
    assert.equal(f.subscriptions.size, 0);
    const result = await runtime.actions['superagent.previous-scope']({}, undefined, owner);
    assert.deepEqual(result, { render: 'rows', data: { rows: [
      { key: 'coordinatorId', label: '助手 Agent', detail: 'coordinator' },
      { key: 'workerIds', label: '执行 Agent（1）', detail: 'worker' },
      { key: 'threadIds', label: '监听会话（1）', detail: 'source-a' },
    ], empty: '没有上一版保存的成员或会话。' } });
    const importer = { ...owner, actionId: 'import', requestId: 'import-old' };
    await assert.rejects(async () => runtime.actions['superagent.import-scope']({}, undefined, importer), /确认/);
    assert.equal(f.config.size, 0);
    const imported = await runtime.actions['superagent.import-scope']({}, undefined, { ...importer, confirmed: true });
    assert.deepEqual((imported as { targetValues: unknown }).targetValues,
      { coordinatorId: 'coordinator', workerIds: '["worker"]', threadIds: '["source-a"]' });
    assert.equal(f.config.size, 0, 'only the Host may write declared targets');
    assert.deepEqual((await f.host.storage.get('preferences'))?.value, old);
    assert.equal(f.sent.size, 0);
    await f.host.storage.set('preferences', { ...old, coordinatorId: undefined, threadIds: undefined, workerIds: [] });
    const partial = await runtime.actions['superagent.import-scope']({}, undefined, { ...importer, confirmed: true });
    assert.deepEqual((partial as { targetValues: unknown }).targetValues, { workerIds: '[]' });
    await f.host.storage.set('preferences', { ...old, threadIds: ['removed-source'] });
    await assert.rejects(async () => runtime.actions['superagent.import-scope']({}, undefined, { ...importer, confirmed: true }), /会话.*手动选择/);
    await f.host.storage.set('preferences', { name: 'fresh', enabled: false });
    assert.deepEqual(await runtime.actions['superagent.previous-scope']({}, undefined, owner),
      { render: 'rows', data: { rows: [], empty: '没有上一版保存的成员或会话。' } });
    await assert.rejects(async () => runtime.actions['superagent.import-scope']({}, undefined, { ...importer, confirmed: true }), /没有上一版/);
  } finally { await runtime.stop({ reason: 'test' }); }
});

test('clearing the Host selection survives refresh and restart, even with retained work and legacy choices', async () => {
  const f = fixture();
  const legacy = { ...f.preferences, started: true, coordinatorId: 'coordinator', workerIds: ['worker'], threadIds: ['source-a'] };
  await f.host.storage.set('preferences', legacy);
  const ids = { mainThreadId: 'old-main', coordinationThreadId: 'old-coordination' };
  await f.host.storage.set('runtime', ids);
  const threads = [ids.mainThreadId, ids.coordinationThreadId];
  const existing = f.threads.get('source-a')!;
  for (const id of threads) f.threads.set(id, { ...existing, id, preferredCats: ['coordinator'] });
  const legacyDelivery = event('alpha20-coordinator-wake', 'source-a');
  const oldInbox = { delivery: legacyDelivery, phase: 'done', attempt: 0, receivedAt: 1, coordinationThreadId: ids.coordinationThreadId };
  await f.host.storage.set(`inbox:${legacyDelivery.deliveryId}`, oldInbox);
  f.config.set('coordinatorId', 'coordinator');
  f.config.set('workerIds', '["worker"]');
  f.config.set('threadIds', '["source-a"]');
  const first = await startSuperagent(f.host);
  assert.deepEqual(threads.map(id => f.threads.get(id)?.preferredCats), [['coordinator'], ['coordinator']]);
  const work = { key: 'prior', title: 'Old work', outcome: 'keep', workerId: 'worker', threadId: 'outside',
    sourceThreadId: 'source-b', sourceMessageId: 'prior-message' };
  await f.host.storage.set('work:prior', work);
  await f.host.storage.set('queue', { works: ['prior'] });
  f.config.set('coordinatorId', 'worker');
  f.config.set('workerIds', '["coordinator"]');
  f.config.set('threadIds', '["source-b"]');
  await first.configRefresh?.();
  assert.deepEqual(threads.map(id => f.threads.get(id)?.preferredCats), [['worker'], ['worker']]);
  assert.deepEqual((await readPreferences(f.host)).workerIds, ['coordinator']);
  assert.equal(f.subscriptions.has('source-a'), false);
  assert.equal(f.subscriptions.has('source-b'), true);
  const previousMessages = [...f.sent.entries()];
  f.config.delete('coordinatorId');
  await first.configRefresh?.();
  const clearedAssistant = await readPreferences(f.host);
  assert.equal(clearedAssistant.coordinatorId, undefined);
  assert.deepEqual(clearedAssistant.workerIds, ['coordinator']);
  assert.deepEqual(clearedAssistant.threadIds, ['source-b']);
  assert.deepEqual(threads.map(id => f.threads.get(id)?.preferredCats), [[], []]);
  await first.actions['superagent.observe'](event('without-assistant', 'source-b'));
  await first.actions['superagent.tick']({});
  assert.equal([...f.sent.values()].some(message => message.wake), false);
  f.config.set('workerIds', '[]');
  f.config.delete('threadIds');
  await first.configRefresh?.();
  assert.deepEqual(threads.map(id => f.threads.get(id)?.preferredCats), [[], []]);
  await first.stop({ reason: 'test' });
  const restarted = await startSuperagent(f.host);
  try {
    const active = await readPreferences(f.host);
    assert.equal(active.coordinatorId, undefined);
    assert.deepEqual(active.workerIds, []);
    assert.deepEqual(active.threadIds, []);
    assert.deepEqual(threads.map(id => f.threads.get(id)?.preferredCats), [[], []]);
    assert.equal(f.subscriptions.has('source-b'), false);
    assert.equal(f.subscriptions.has('outside'), true);
    await restarted.actions['superagent.observe'](event('after-clear'));
    await restarted.actions['superagent.tick']({});
    assert.deepEqual([...f.sent.entries()], previousMessages);
    assert.deepEqual((await f.host.storage.get('runtime'))?.value, ids);
    assert.deepEqual(inboxSchema.parse((await f.host.storage.get(`inbox:${legacyDelivery.deliveryId}`))?.value), oldInbox);
    assert.deepEqual((await f.host.storage.get('work:prior'))?.value, work);
    assert.deepEqual((await f.host.storage.get('preferences'))?.value, legacy);
  } finally { await restarted.stop({ reason: 'test' }); }
});
