import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildWechatReminderText,
  deliverWechatPersonalNotice,
  pollWeixinLogin,
  pollWeixinPairing,
  readWechatPersonalOverview,
  startWeixinLogin,
  WECHAT_CONNECTOR_PLUGIN_ID,
} from '../runtime/wechat-personal.js';

const DETAIL_PATH = `/api/plugin-manager/plugins/${WECHAT_CONNECTOR_PLUGIN_ID}`;
const ACTION_PREFIX = `/api/plugins/${WECHAT_CONNECTOR_PLUGIN_ID}/actions/`;

function connectorDetail(overrides: Record<string, unknown> = {}) {
  return {
    plugin: {
      installedVersion: '0.1.0-alpha.10',
      intent: 'enabled',
      live: 'running',
      config: 'ready',
      ...overrides,
    },
  };
}

function inspection(overrides: Record<string, unknown> = {}) {
  return {
    loggedIn: true,
    authInvalid: false,
    generation: 'generation-1',
    targets: [
      { targetRef: 'wt_AAAA', label: '微信私聊 · AAAA', shortId: 'AAAA', available: true },
    ],
    binding: { state: 'active' },
    test: null,
    ...overrides,
  };
}

function config(overrides: Record<string, unknown> = {}) {
  return {
    channel: 'wechat-personal',
    targetRef: 'wt_AAAA',
    generation: 'generation-1',
    targetLabel: '微信私聊 · AAAA',
    legacyThread: '',
    timing: 'leaving',
    notifyConfirmations: true,
    notifyMentions: true,
    notifyDone: true,
    ...overrides,
  };
}

type ActionHandler = (body: Record<string, unknown>) => unknown;

function fakeUpstream(
  options: {
    detail?: ReturnType<typeof connectorDetail> | null;
    inspect?: ReturnType<typeof inspection>;
    actions?: Record<string, ActionHandler>;
  } = {},
) {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const detail = options.detail === undefined ? connectorDetail() : options.detail;
  return {
    calls,
    async json(method: string, path: string, body?: unknown) {
      calls.push({ method, path, ...(body === undefined ? {} : { body }) });
      if (method === 'GET' && path === DETAIL_PATH) {
        if (detail === null) throw Object.assign(new Error('HTTP 404'), { status: 404 });
        return detail;
      }
      if (method === 'POST' && path.startsWith(ACTION_PREFIX)) {
        const parts = path.slice(ACTION_PREFIX.length).split('/');
        const action = parts[parts.length - 1];
        if (parts[0] === 'weixin_reminder' && action === 'inspect' && !options.actions) {
          return { ok: true, render: 'text', data: { text: 'ok', result: options.inspect ?? inspection() } };
        }
        const handler = options.actions?.[action];
        if (!handler) {
          throw Object.assign(new Error(`HTTP 404 Action '${action}' is not declared`), { status: 404 });
        }
        const result = handler((body ?? {}) as Record<string, unknown>);
        if (parts[0] === 'weixin_qr_login') return result;
        return { ok: true, render: 'text', data: { text: 'ok', result } };
      }
      throw new Error(`unexpected upstream request: ${method} ${path}`);
    },
  };
}

test('overview trusts connector authorization and never reads ordinary conversation titles', async () => {
  const upstream = fakeUpstream();
  const overview = await readWechatPersonalOverview(upstream, { config: config() });
  assert.equal(overview.ready, true);
  assert.equal(overview.capability, 'supported');
  assert.equal(overview.binding.state, 'active');
  assert.equal(overview.binding.targetRef, 'wt_AAAA');
  assert.equal(overview.targets.length, 1);
  assert.equal(
    upstream.calls.some((call) => call.path.includes('/api/threads')),
    false,
    'no ordinary thread list is consulted for WeChat notification binding',
  );
  assert.equal(
    upstream.calls.some((call) => call.method === 'POST' && call.path.includes('/weixin_reminder/inspect')),
    true,
  );
});

test('legacy Thread settings pause and never fall back to a latest conversation', async () => {
  const upstream = fakeUpstream({
    inspect: inspection({
      targets: [
        { targetRef: 'wt_AAAA', label: '微信私聊 · AAAA', shortId: 'AAAA', available: true },
        { targetRef: 'wt_BBBB', label: '微信私聊 · BBBB', shortId: 'BBBB', available: true },
      ],
    }),
  });
  const legacy = await readWechatPersonalOverview(upstream, {
    config: config({ targetRef: '', generation: '', legacyThread: 'thread-ordinary' }),
  });
  assert.equal(legacy.ready, false);
  assert.equal(legacy.binding.state, 'paused');
  assert.equal(legacy.binding.reason, 'legacy_unconfirmed');
  assert.equal(legacy.binding.targetRef, '');
  assert.equal(
    upstream.calls.some((call) => call.method === 'POST' && call.path.includes('/weixin_reminder/send')),
    false,
  );
  const empty = await readWechatPersonalOverview(fakeUpstream(), {
    config: config({ targetRef: '', generation: '', legacyThread: '' }),
  });
  assert.equal(empty.binding.reason, 'needs_target');
  assert.equal(empty.ready, false);
});

test('a changed login or vanished target pauses the old binding even when another target exists', async () => {
  for (const state of ['auth_changed', 'target_missing', 'needs_login']) {
    const upstream = fakeUpstream({ inspect: inspection({ binding: { state } }) });
    const overview = await readWechatPersonalOverview(upstream, { config: config() });
    assert.equal(overview.ready, false, state);
    assert.equal(overview.binding.state, 'paused', state);
    assert.equal(overview.binding.targetRef, 'wt_AAAA', state);
    assert.equal(
      upstream.calls.some((call) => call.method === 'POST' && call.path.includes('/weixin_reminder/test')),
      false,
      'overview must not start a test or choose a replacement target',
    );
  }
});

test('an older connector or a failed inspection is not reported as ready', async () => {
  const old = fakeUpstream({ actions: {} });
  const oldOverview = await readWechatPersonalOverview(old, { config: config() });
  assert.equal(oldOverview.capability, 'unsupported');
  assert.equal(oldOverview.needsUpdate, true);
  assert.equal(oldOverview.ready, false);
  assert.equal(oldOverview.binding.reason, 'needs_update');

  const unavailable = fakeUpstream({
    actions: {
      inspect: () => {
        const error = new Error('Action failed: 暂时不可用');
        (error as Error & { status?: number }).status = 502;
        throw error;
      },
    },
  });
  const unavailableOverview = await readWechatPersonalOverview(unavailable, { config: config() });
  assert.equal(unavailableOverview.ready, false);
  assert.equal(unavailableOverview.binding.reason, 'temporarily_unavailable');
  assert.equal(unavailableOverview.running, true, 'a reachable plugin is not mislabeled as missing');
});

test('a missing connector is known-missing, while an unreadable status stays unknown', async () => {
  const missing = await readWechatPersonalOverview(fakeUpstream({ detail: null }), {
    config: config({ targetRef: '', generation: '' }),
  });
  assert.equal(missing.known, true);
  assert.equal(missing.installed, false);
  assert.equal(missing.ready, false);
  const unreadable = await readWechatPersonalOverview(
    {
      async json() {
        throw new Error('fetch failed');
      },
    },
    { config: config() },
  );
  assert.equal(unreadable.known, false);
  assert.equal(unreadable.ready, false);
  assert.equal(unreadable.binding.state, 'paused');
});

test('auto reminders use the connector exact-target send action and carry only category text', async () => {
  const upstream = fakeUpstream({
    actions: {
      inspect: () => inspection(),
      send: () => ({ state: 'accepted' }),
    },
  });
  const result = await deliverWechatPersonalNotice({
    upstream,
    config: config(),
    payload: { kind: 'decision', title: 'Secret task title', summary: 'secret details', wechatText: undefined },
    requestId: 'uu-decision-12345678',
  });
  assert.equal(result.sent, true);
  const sendCall = upstream.calls.find((call) => call.path.endsWith('/weixin_reminder/send'));
  assert.ok(sendCall);
  const body = sendCall.body as Record<string, unknown>;
  assert.equal(body.targetRef, 'wt_AAAA');
  assert.equal(body.generation, 'generation-1');
  assert.equal(body.requestId, 'uu-decision-12345678');
  assert.equal(body.text, '【UU 远程】猫猫在等你，请回到 Clowder 查看。');
  assert.doesNotMatch(String(body.text), /Secret task title|secret details/);
  assert.equal(
    upstream.calls.some((call) => call.path.includes('/messages') || call.path.includes('/threads')),
    false,
    'delivery does not write a normal thread or depend on Host thread broadcasts',
  );
});

test('delivery refuses legacy/empty configurations without touching the connector', async () => {
  const upstream = fakeUpstream();
  await assert.rejects(
    () =>
      deliverWechatPersonalNotice({
        upstream,
        config: config({ targetRef: '', generation: '' }),
        payload: { kind: 'done' },
        requestId: 'uu-done-12345678',
      }),
    /确认接收微信/,
  );
  assert.equal(upstream.calls.length, 0);
  assert.match(buildWechatReminderText({ kind: 'done', title: '私有任务' }), /【UU 远程】/);
  assert.doesNotMatch(buildWechatReminderText({ kind: 'done', title: '私有任务' }), /私有任务/);
});

test('QR login uses the connector declared operation and keeps its token out of UU data', async () => {
  const upstream = fakeUpstream({
    actions: {
      'qr-generate': () => ({ ok: true, render: 'img', data: { url: 'data:image/png;base64,AA==' } }),
      'qr-status': () => ({
        ok: true,
        render: 'status',
        data: { status: 'confirmed' },
        targetValues: { botToken: 'secret-token' },
      }),
    },
  });
  const login = await startWeixinLogin(upstream);
  assert.equal(login.qrDataUrl, 'data:image/png;base64,AA==');
  const polled = await pollWeixinLogin(upstream);
  assert.deepEqual(polled, { state: 'confirmed' });
  assert.equal(JSON.stringify(login).includes('secret-token'), false);
  assert.equal(
    upstream.calls.some((call) => call.path.includes('/weixin_qr_login/qr-generate')),
    true,
  );
});

test('pairing poll forwards bounded attempt feedback without conversation data', async () => {
  let reply: Record<string, unknown> = { state: 'waiting', attemptsRemaining: 4 };
  const upstream = fakeUpstream({ actions: { 'poll-pairing': () => reply } });
  assert.deepEqual(await pollWeixinPairing(upstream, 'pair-1'), {
    state: 'waiting',
    attemptsRemaining: 4,
  });
  reply = { state: 'expired', reason: 'too_many_attempts', attemptsRemaining: 0 };
  assert.deepEqual(await pollWeixinPairing(upstream, 'pair-1'), {
    state: 'expired',
    reason: 'too_many_attempts',
    attemptsRemaining: 0,
  });
  assert.deepEqual(upstream.calls[0]?.body, { source: 'uu-remote', pairingId: 'pair-1' });
});
