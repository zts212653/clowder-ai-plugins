import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildWechatReminderText,
  deliverWechatPersonalNotice,
  readWechatPersonalOverview,
  WECHAT_CONNECTOR_PLUGIN_ID,
  WECHAT_REMINDER_IDENTITY,
} from '../runtime/wechat-personal.js';

const PLUGIN_DETAIL = `/api/plugin-manager/plugins/${WECHAT_CONNECTOR_PLUGIN_ID}`;

function connectorDetail(overrides: Record<string, unknown> = {}) {
  return {
    plugin: {
      installedVersion: '0.1.0-alpha.8',
      intent: 'enabled',
      live: 'running',
      config: 'ready',
      ...overrides,
    },
  };
}

function fakeUpstream(
  options: { connector?: ReturnType<typeof connectorDetail> | null; threads?: unknown[] } = {},
) {
  const connector = options.connector === undefined ? connectorDetail() : options.connector;
  const threads = options.threads ?? [];
  return {
    async json(method: string, url: string) {
      if (method === 'GET' && url === PLUGIN_DETAIL) {
        if (connector === null) throw new Error('HTTP 404');
        return connector;
      }
      if (method === 'GET' && url.startsWith('/api/threads?')) return { threads };
      throw new Error(`unexpected upstream request: ${method} ${url}`);
    },
  };
}

function fakeHost() {
  const sent: Array<Record<string, unknown>> = [];
  const host = {
    pluginInstanceId: 'inst-uu-1',
    messaging: {
      async send(input: Record<string, unknown>) {
        sent.push(input);
        return { messageId: 'msg-notice-1', threadId: input.threadId, revision: 1 };
      },
    },
    log() {},
  };
  return { host, sent };
}

const wechatThreads = [
  { id: 'thread-wechat-old', title: 'WeChat wxid-old', updatedAt: 100 },
  { id: 'thread-regular', title: '日常巡检', updatedAt: 900 },
  { id: 'thread-wechat-new', title: 'WeChat wxid-new', updatedAt: 300 },
];

test('WeChat Personal overview finds the newest connector-created thread without private connector state', async () => {
  const overview = await readWechatPersonalOverview(fakeUpstream({ threads: wechatThreads }));
  assert.equal(overview.known, true);
  assert.equal(overview.installed, true);
  assert.equal(overview.enabled, true);
  assert.equal(overview.running, true);
  assert.equal(overview.ready, true);
  assert.deepEqual(
    overview.threads.map((thread: { threadId: string }) => thread.threadId),
    ['thread-wechat-new', 'thread-wechat-old'],
  );
  assert.equal(overview.selectedThreadId, 'thread-wechat-new');
});

test('WeChat Personal overview exposes explicit target and connector blockers', async () => {
  const configured = await readWechatPersonalOverview(
    fakeUpstream({ threads: [] }),
    { configuredThreadId: 'thread-custom' },
  );
  assert.equal(configured.threads[0]?.threadId, 'thread-custom');
  assert.equal(configured.selectedThreadId, 'thread-custom');
  assert.equal(configured.ready, true);

  const disabled = await readWechatPersonalOverview(
    fakeUpstream({ connector: connectorDetail({ intent: 'disabled', live: 'stopped' }), threads: wechatThreads }),
  );
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.running, false);
  assert.equal(disabled.ready, false);

  const missingThread = await readWechatPersonalOverview(fakeUpstream({ threads: [] }));
  assert.equal(missingThread.installed, true);
  assert.equal(missingThread.ready, false);
  assert.equal(missingThread.selectedThreadId, '');

  const unknown = await readWechatPersonalOverview(fakeUpstream({ connector: null, threads: [] }));
  assert.equal(unknown.known, false);
  assert.equal(unknown.installed, false);
  assert.equal(unknown.ready, false);
});

test('deliverWechatPersonalNotice sends a plugin-authored message without waking cats', async () => {
  const { host, sent } = fakeHost();
  const result = await deliverWechatPersonalNotice({
    host,
    upstream: fakeUpstream({ threads: wechatThreads }),
    payload: { kind: 'decision', wechatText: '【UU 远程】通知测试\n打开 UU 处理。' },
  });

  assert.equal(result.sent, true);
  assert.equal(result.threadId, 'thread-wechat-new');
  assert.equal(result.messageId, 'msg-notice-1');
  assert.equal(sent.length, 1);
  const input = sent[0]!;
  assert.equal(input.threadId, 'thread-wechat-new');
  assert.equal(input.identity, WECHAT_REMINDER_IDENTITY);
  assert.equal('wake' in input, false, 'notification bridge must not wake any cat');
  assert.match(String(input.idempotencyKey), /^uu-remote:decision:/);
  const payload = input.payload as {
    provenance: { origin: { kind: string; instanceId: string }; epistemicStatus: string };
    elements: Array<{ kind: string; payload: { text: string } }>;
  };
  assert.deepEqual(payload.provenance.origin, { kind: 'plugin', instanceId: 'inst-uu-1' });
  assert.equal(payload.provenance.epistemicStatus, 'observation');
  assert.equal(payload.elements[0]?.kind, 'text');
  assert.equal(payload.elements[0]?.payload.text, '【UU 远程】通知测试\n打开 UU 处理。');
});

test('deliverWechatPersonalNotice can use an explicit thread and falls back to plain text', async () => {
  const { host, sent } = fakeHost();
  await deliverWechatPersonalNotice({
    host,
    upstream: fakeUpstream({ threads: wechatThreads }),
    threadId: 'thread-wechat-old',
    payload: { kind: 'done', title: '任务 · 已完成', summary: '猫猫 刚刚收工' },
  });
  assert.equal(sent[0]?.threadId, 'thread-wechat-old');
  const text = (sent[0]?.payload as { elements: Array<{ payload: { text: string } }> }).elements[0]?.payload.text;
  assert.match(text, /^【UU 远程】任务 · 已完成/);
  assert.match(text, /猫猫 刚刚收工/);
  assert.match(buildWechatReminderText({}), /【UU 远程】/);
});

test('deliverWechatPersonalNotice fails clearly when the connector is not ready', async () => {
  const { host, sent } = fakeHost();
  await assert.rejects(
    () =>
      deliverWechatPersonalNotice({
        host,
        upstream: fakeUpstream({ connector: connectorDetail({ intent: 'disabled', live: 'stopped' }) }),
        payload: { kind: 'test', title: '测试' },
      }),
    /启用 WeChat Personal Connector/,
  );
  assert.equal(sent.length, 0);

  await assert.rejects(
    () =>
      deliverWechatPersonalNotice({
        host,
        upstream: fakeUpstream({ threads: [] }),
        payload: { kind: 'test', title: '测试' },
      }),
    /发一条消息/,
  );
  assert.equal(sent.length, 0);

  await assert.rejects(
    () =>
      deliverWechatPersonalNotice({
        host: { pluginInstanceId: 'inst-uu-1', messaging: undefined },
        upstream: fakeUpstream({ threads: wechatThreads }),
        payload: { kind: 'test', title: '测试' },
      }),
    /不支持插件消息投递/,
  );
});
