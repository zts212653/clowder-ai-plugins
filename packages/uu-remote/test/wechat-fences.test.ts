import assert from 'node:assert/strict';
import test from 'node:test';
import { RemoteWorkspaceService } from '../runtime/service.js';
import { PushMonitor, readPushConfig } from '../runtime/notifier.js';

function fixture() {
  const config: Record<string, string> = { pushChannel: 'wechat-personal', wechatTargetRef: 'A', wechatTargetGeneration: 'G' };
  const host = { config: { get: async (key: string) => config[key] }, secrets: { get: async () => undefined } };
  const posts: string[] = [];
  const upstream = { async json(method: string, path: string) {
    if (method === 'POST') posts.push(path);
    if (path.includes('/actions/')) return { data: { result: { state: 'accepted', loggedIn: true, generation: 'G',
      targets: [{ targetRef: 'A', label: 'A', available: true }], binding: { state: 'active' } } } };
    return { plugin: { installedVersion: '1', live: 'running', config: 'ready', intent: 'enabled', lifecycleRevision: 7,
      configFields: Object.entries(config).map(([key, currentValue]) => ({ key, currentValue })) } };
  } };
  const service = new RemoteWorkspaceService({ host, upstream, displayProbe: async () => null });
  return { service, config, posts, host };
}

test('changing the target during presence detection drops the old event', async () => {
  const { service, config, posts, host } = fixture();
  let baseline = true;
  service.snapshotForPush = async () => ({ decisions: baseline ? [] : [{ id: 'for-A' }] });
  const monitor = new PushMonitor({ host, service, displayProbe: async () => {
    config.wechatTargetRef = 'B';
    return { presence: { anyScreenUnlockedAndOpen: false } };
  } });
  monitor.config = await readPushConfig(host);
  await monitor.tick();
  baseline = false;
  await monitor.tick();
  assert.deepEqual(posts, []);
  config.wechatTargetRef = 'A';
  monitor.displayProbe = async () => null;
  service.snapshotForPush = async () => ({ decisions: [{ id: 'for-A' }, { id: 'new-A' }] });
  await monitor.tick();
  assert.equal(posts.length, 1);
  assert.ok(posts[0]?.endsWith('/send'));
});

test('recheck cannot report success while the live target differs from persisted settings', async () => {
  const { service, config, host } = fixture();
  Object.assign(config, { pushTiming: 'always', pushOnConfirmations: 'true', pushOnMentions: 'false', pushOnDone: 'true' });
  const request = { editFence: { revision: 6 }, targetRef: 'A', generation: 'G', expectedPreferences: {
    timing: 'always', confirmations: true, mentions: false, done: true } };
  assert.equal((await service.recheckWechatSave(request)).state, 'saved');
  host.config.get = async key => key === 'wechatTargetRef' ? 'B' : config[key];
  assert.equal((await service.recheckWechatSave(request)).state, 'pending');
});

test('stale close cannot disable another channel even if lifecycle revision is unchanged', async () => {
  const { service, config, posts } = fixture();
  const { editFence } = await service.wechatPersonalOverview();
  config.pushChannel = 'ntfy';
  assert.equal((await service.disableWechatReminder({ editFence })).state, 'conflict');
  assert.ok(!posts.some(p => p.endsWith('/configuration')));
});

test('a paused or wrong-generation snapshot cannot confirm a pending save', async () => {
  const { service } = fixture();
  const request = { expect: 'on', editFence: { revision: 6 }, targetRef: 'A', generation: 'G', expectedPreferences: {
    timing: 'leaving', confirmations: true, mentions: true, done: true } };
  for (const [ready, generation] of [[false, 'G'], [true, 'other']] as const) {
    service.wechatPersonalOverview = async () => ({ inUse: true, ready, editFence: { revision: 7 }, preferences: request.expectedPreferences,
      binding: { targetRef: 'A', generation, state: ready ? 'active' : 'paused' } });
    assert.equal((await service.recheckWechatSave(request)).state, 'pending');
  }
});
