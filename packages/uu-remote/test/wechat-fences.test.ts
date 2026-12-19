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

test('recheck accepts the rotated authorization generation only when it matches the live binding', async () => {
  const { service, config } = fixture();
  Object.assign(config, {
    pushTiming: 'always',
    pushOnConfirmations: 'true',
    pushOnMentions: 'false',
    pushOnDone: 'true',
    wechatTargetGeneration: 'H',
  });
  const expectedPreferences = { timing: 'always', confirmations: true, mentions: false, done: true };
  service.wechatPersonalOverview = async () => ({
    inUse: true,
    ready: true,
    generation: 'H',
    editFence: { revision: 7, channel: 'wechat-personal', targetRef: 'A', generation: 'H' },
    preferences: expectedPreferences,
    binding: { targetRef: 'A', generation: 'H', state: 'active' },
  });
  const result = await service.recheckWechatSave({
    expect: 'on',
    editFence: { revision: 6, channel: 'wechat-personal', targetRef: 'A', generation: 'G' },
    targetRef: 'A',
    generation: 'G',
    expectedPreferences,
  });
  assert.equal(result.state, 'saved');
});

function confirmFixture() {
  const config = new Map<string, string>([
    ['pushChannel', 'wechat-personal'],
    ['wechatTargetRef', 'A'],
    ['wechatTargetGeneration', 'G'],
    ['wechatTargetLabel', '微信私聊 · A'],
    ['pushTiming', 'leaving'],
    ['pushOnConfirmations', 'true'],
    ['pushOnMentions', 'true'],
    ['pushOnDone', 'true'],
  ]);
  const calls: string[] = [];
  let revision = 7;
  let authGeneration = 'G';
  let confirmed = 'A';
  let writeMode: 'apply' | 'conflict' = 'apply';
  const host = { config: { get: async (key: string) => config.get(key) }, secrets: { get: async () => undefined } };
  const target = (targetRef: string) => ({ targetRef, label: `微信私聊 · ${targetRef}`, shortId: targetRef, available: true });
  const upstream = {
    async json(method: string, path: string, body?: Record<string, unknown>) {
      if (method === 'GET' && path === '/api/plugin-manager/plugins/official.connector.weixin') {
        return { plugin: { installedVersion: '0.1.0-alpha.10', intent: 'enabled', live: 'running', config: 'ready' } };
      }
      if (method === 'GET' && path === '/api/plugin-manager/plugins/official.uu-remote') {
        return {
          plugin: {
            lifecycleRevision: revision,
            configFields: [...config.entries()].map(([key, currentValue]) => ({ key, currentValue })),
          },
        };
      }
      if (method === 'POST' && path.includes('/actions/weixin_reminder/confirm')) {
        calls.push('confirm');
        authGeneration = 'H';
        confirmed = String(body?.targetRef ?? '');
        return { data: { result: { state: 'active', targetRef: confirmed, label: `微信私聊 · ${confirmed}`, generation: authGeneration } } };
      }
      if (method === 'POST' && path.includes('/actions/weixin_reminder/inspect')) {
        const generation = String(body?.generation ?? '');
        const targetRef = String(body?.targetRef ?? '');
        const binding = generation !== authGeneration
          ? { state: 'auth_changed' }
          : targetRef !== confirmed
            ? { state: 'not_confirmed' }
            : { state: 'active' };
        return {
          data: {
            result: {
              loggedIn: true, authInvalid: false, generation: authGeneration,
              targets: [target('A'), target('B')], binding, test: null,
            },
          },
        };
      }
      if (method === 'POST' && path.endsWith('/contributions/configuration')) {
        calls.push('write');
        if (writeMode === 'conflict') throw Object.assign(new Error('settings changed elsewhere'), { status: 409 });
        if (body?.expectedRevision !== revision) throw Object.assign(new Error('settings changed elsewhere'), { status: 409 });
        for (const update of body.updates as Array<{ key: string; value: string | null }>) {
          if (update.value === null) config.delete(update.key);
          else config.set(update.key, update.value);
        }
        revision += 1;
        return {};
      }
      throw new Error(`unexpected upstream call: ${method} ${path}`);
    },
  };
  const service = new RemoteWorkspaceService({ host, upstream, displayProbe: async () => null });
  return {
    service, config,
    calls,
    setWriteMode(value: 'apply' | 'conflict') { writeMode = value; },
  };
}

test('confirmation advances the saved authorization generation returned by the connector', async () => {
  const f = confirmFixture();
  const before = await f.service.wechatPersonalOverview();
  assert.equal(before.ready, true);
  const targetB = before.targets.find((row: { targetRef: string }) => row.targetRef === 'B');
  const result = await f.service.confirmWechatReminder({
    editFence: before.editFence,
    testId: 'test-B',
    targetRef: 'B',
    generation: targetB.generation,
    preferences: { timing: 'leaving', confirmations: true, mentions: true, done: true },
  });
  assert.equal(result.state, 'saved');
  assert.equal(result.generation, 'H');
  assert.equal(f.config.get('wechatTargetRef'), 'B');
  assert.equal(f.config.get('wechatTargetGeneration'), 'H');
  assert.deepEqual(f.calls, ['confirm', 'write']);
  const after = await f.service.wechatPersonalOverview();
  assert.equal(after.ready, true);
  assert.equal(after.binding.generation, 'H');
});

test('confirmation preflights a stale edit fence without calling the connector', async () => {
  const f = confirmFixture();
  const before = await f.service.wechatPersonalOverview();
  const result = await f.service.confirmWechatReminder({
    editFence: { ...before.editFence, revision: before.editFence.revision - 1 },
    testId: 'test-B',
    targetRef: 'B',
    generation: before.targets.find((row: { targetRef: string }) => row.targetRef === 'B').generation,
    preferences: { timing: 'leaving', confirmations: true, mentions: true, done: true },
  });
  assert.equal(result.state, 'conflict');
  assert.deepEqual(f.calls, []);
  assert.equal(f.config.get('wechatTargetRef'), 'A');
  assert.equal(f.config.get('wechatTargetGeneration'), 'G');
});

test('a save conflict after confirmation exposes a paused old target, not stale active state', async () => {
  const f = confirmFixture();
  const before = await f.service.wechatPersonalOverview();
  f.setWriteMode('conflict');
  const result = await f.service.confirmWechatReminder({
    editFence: before.editFence,
    testId: 'test-B',
    targetRef: 'B',
    generation: before.targets.find((row: { targetRef: string }) => row.targetRef === 'B').generation,
    preferences: { timing: 'leaving', confirmations: true, mentions: true, done: true },
  });
  assert.equal(result.state, 'conflict');
  assert.deepEqual(f.calls, ['confirm', 'write']);
  assert.equal(f.config.get('wechatTargetRef'), 'A');
  const after = await f.service.wechatPersonalOverview();
  assert.equal(after.ready, false);
  assert.equal(after.binding.state, 'paused');
  assert.equal(after.binding.reason, 'auth_changed');
});
