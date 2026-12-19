import assert from 'node:assert/strict';
import test from 'node:test';
import { createWeixinSettings } from './settings.js';
import { consumeNotificationPairing } from './notification-targets.js';
import {
  acknowledgeNotificationLoginForHost,
  consumeNotificationPairingForHost,
} from './notification-actions.js';

function memoryStorage() {
  const entries = new Map<string, { revision: number; value: unknown }>();
  let revision = 0;
  return {
    entries,
    async get(key: string) {
      const entry = entries.get(key);
      return entry ? { revision: entry.revision, value: structuredClone(entry.value) } : undefined;
    },
    async set(key: string, value: unknown) {
      revision += 1;
      entries.set(key, { revision, value: structuredClone(value) });
      return { revision };
    },
    async compareAndSet(key: string, expected: number | null, value: unknown) {
      const current = entries.get(key)?.revision ?? null;
      if (current !== expected) return { applied: false, ...(current === null ? {} : { revision: current }) };
      revision += 1;
      entries.set(key, { revision, value: structuredClone(value) });
      return { applied: true, revision };
    },
  };
}

function fixture(initialToken = 'token-a') {
  const storage = memoryStorage();
  const secrets: Record<string, string | undefined> = { botToken: initialToken };
  const logs: Array<{ level: string; message: string; fields?: Record<string, unknown> }> = [];
  const host = {
    pluginInstanceId: 'fixture',
    dataPath: '/isolated',
    storage,
    secrets: { get: async (key: string) => secrets[key] },
    config: { get: async () => undefined },
    log(level: string, message: string, fields?: Record<string, unknown>) {
      logs.push({ level, message, ...(fields ? { fields } : {}) });
    },
  } as never;
  const actions = createWeixinSettings(host).actions as Record<string, (input?: unknown) => Promise<any>>;
  const call = async (name: string, input: Record<string, unknown> = {}) => {
    const result = await actions[`weixin.notification-${name}`]!({ input });
    assert.equal(result?.render, 'text');
    return result.data.result;
  };
  const setContexts = async (contextTokens: Record<string, string>) => {
    await storage.set('provider-session', { contextTokens });
  };
  const setToken = (token: string) => {
    secrets.botToken = token;
  };
  return { host, storage, secrets, logs, actions, call, setContexts, setToken };
}

function fakeWeixinFetch(
  handler: (request: { to?: string; text?: string; clientId?: string }) => Response | Promise<Response>,
) {
  const original = globalThis.fetch;
  const requests: Array<{ url: string; to?: string; text?: string; clientId?: string }> = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const body = init?.body ? (JSON.parse(String(init.body)) as { msg?: Record<string, unknown> }) : {};
    const request = {
      url: String(input),
      to: body.msg ? String(body.msg.to_user_id ?? '') : undefined,
      text: body.msg
        ? String((body.msg.item_list as Array<{ text_item?: { text?: string } }>)?.[0]?.text_item?.text ?? '')
        : undefined,
      clientId: body.msg ? String(body.msg.client_id ?? '') : undefined,
    };
    requests.push(request);
    return handler(request);
  }) as typeof fetch;
  return {
    requests,
    restore() {
      globalThis.fetch = original;
    },
  };
}

function accepted(): Response {
  return new Response(JSON.stringify({ ret: 0 }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

async function pairTarget(
  fixtureValue: ReturnType<typeof fixture>,
  chatId = 'chat-a',
  contextToken = 'context-a',
) {
  await fixtureValue.setContexts({
    ...((fixtureValue.storage.entries.get('provider-session')?.value as { contextTokens?: Record<string, string> })?.contextTokens ?? {}),
    [chatId]: contextToken,
  });
  const started = await fixtureValue.call('pair-start');
  const consumed = await consumeNotificationPairingForHost(fixtureValue.host, {
    chatId,
    text: `绑定 ${started.code}`,
  });
  assert.equal(consumed.paired, true);
  const paired = await fixtureValue.call('poll-pairing', { pairingId: started.pairingId });
  assert.equal(paired.state, 'paired');
  assert.equal(typeof paired.targetRef, 'string');
  return { targetRef: paired.targetRef as string, code: started.code as string, pairingId: started.pairingId as string };
}

test('pairing consumes only the exact private-chat command and never authorizes a group', async () => {
  const f = fixture();
  await f.setContexts({ 'chat-group': 'ctx-group' });
  const started = await f.call('pair-start');
  const group = await consumeNotificationPairingForHost(f.host, {
    chatId: 'chat-group',
    text: `绑定 ${started.code}`,
    groupId: 'room-1',
  });
  assert.equal(group.consumed, true, 'drop reserved commands without pairing or forwarding to cats');
  assert.equal(group.paired, undefined);
  let overview = await f.call('inspect');
  assert.equal(overview.targets.length, 0, 'a group message is never a reminder target');

  await f.setContexts({ 'chat-a': 'ctx-a', 'chat-group': 'ctx-group' });
  const wrong = await consumeNotificationPairingForHost(f.host, { chatId: 'chat-a', text: '绑定 000000' });
  assert.equal(wrong.consumed, true, 'reserved pairing text must not wake a cat even when wrong');
  assert.equal(wrong.paired, undefined);
  const consumed = await consumeNotificationPairingForHost(f.host, {
    chatId: 'chat-a',
    text: `绑定 ${started.code}`,
  });
  assert.equal(consumed.paired, true);
  overview = await f.call('inspect');
  assert.equal(overview.targets.length, 1);
  assert.equal(overview.targets[0].available, true);
  assert.equal(overview.targets[0].shortId.length, 4);
  assert.equal('chatId' in overview.targets[0], false, 'raw provider identifiers never leave the connector');
});

test('a pairing code expires after the attempt limit and cannot be replayed', async () => {
  const f = fixture();
  await f.setContexts({ 'chat-a': 'ctx-a' });
  const started = await f.call('pair-start');
  const initial = await f.call('poll-pairing', { pairingId: started.pairingId });
  assert.equal(initial.state, 'waiting');
  assert.equal(initial.attemptsRemaining, 5);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const result = await consumeNotificationPairingForHost(f.host, {
      chatId: 'chat-a',
      text: `绑定 ${String(attempt).padStart(6, '0')}`,
    });
    assert.equal(result.consumed, true);
    if (attempt === 0) {
      const afterWrong = await f.call('poll-pairing', { pairingId: started.pairingId });
      assert.equal(afterWrong.state, 'waiting');
      assert.equal(afterWrong.attemptsRemaining, 4);
    }
  }
  const late = await consumeNotificationPairingForHost(f.host, {
    chatId: 'chat-a',
    text: `绑定 ${started.code}`,
  });
  assert.equal(late.consumed, true);
  assert.equal(late.paired, undefined);
  const polled = await f.call('poll-pairing', { pairingId: started.pairingId });
  assert.equal(polled.state, 'expired');
  assert.equal(polled.reason, 'too_many_attempts');
  assert.equal(polled.attemptsRemaining, 0);
  assert.equal(JSON.stringify(polled).includes('chat-a'), false);
});

test('a new test supersedes the previous test, but only an explicit confirmation authorizes sending', async () => {
  const f = fixture();
  const { targetRef } = await pairTarget(f);
  const overview = await f.call('inspect');
  const generation = overview.generation;

  await assert.rejects(
    () => f.call('send', { targetRef, generation, requestId: 'uu-send-00000001', text: '【UU 远程】未确认' }),
    /尚未通过测试|not_confirmed/,
  );

  const network = fakeWeixinFetch(() => accepted());
  try {
    const first = await f.call('test', {
      targetRef,
      generation,
      requestId: 'uu-test-00000001',
    });
    assert.equal(first.state, 'accepted');
    assert.match(first.code, /^\d{4}$/);
    assert.equal(network.requests.length, 1);
    assert.equal(network.requests[0]?.to, 'chat-a');
    assert.match(String(network.requests[0]?.text), new RegExp(`核对码：${first.code}$`));

    const second = await f.call('test', {
      targetRef,
      generation,
      requestId: 'uu-test-00000002',
    });
    assert.equal(second.state, 'accepted');
    await assert.rejects(
      () => f.call('confirm', { testId: first.testId, targetRef, generation }),
      /测试已失效|test_invalid/,
    );
    const confirmed = await f.call('confirm', { testId: second.testId, targetRef, generation });
    assert.equal(confirmed.state, 'active');
    assert.equal(typeof confirmed.generation, 'string');
    assert.notEqual(confirmed.generation, generation);

    const duplicate = await f.call('test', {
      targetRef,
      generation: confirmed.generation,
      requestId: 'uu-test-00000002',
    });
    assert.equal(duplicate.testId, second.testId);
    assert.equal(network.requests.length, 2, 'retrying one request id must not send twice');
  } finally {
    network.restore();
  }
});

test('sending rechecks authorization and exact target, and the same request id never sends twice', async () => {
  const f = fixture();
  const { targetRef } = await pairTarget(f);
  await f.setContexts({ 'chat-a': 'ctx-a', 'chat-b': 'ctx-b' });
  const overview = await f.call('inspect');
  const generation = overview.generation;
  const network = fakeWeixinFetch(() => accepted());
  try {
    const test = await f.call('test', { targetRef, generation, requestId: 'uu-test-00000010' });
    const confirmed = await f.call('confirm', { testId: test.testId, targetRef, generation });
    const activeGeneration = confirmed.generation;
    const before = network.requests.length;
    const sent = await f.call('send', {
      targetRef,
      generation: activeGeneration,
      requestId: 'uu-send-00000010',
      text: '【UU 远程】猫猫需要你确认，请回到 Clowder 查看。',
    });
    assert.equal(sent.state, 'accepted');
    assert.equal(network.requests.length, before + 1);
    assert.equal(network.requests.at(-1)?.to, 'chat-a');
    assert.equal('chat-b' in (network.requests.at(-1) ?? {}), false);
    const replay = await f.call('send', {
      targetRef,
      generation: activeGeneration,
      requestId: 'uu-send-00000010',
      text: '【UU 远程】猫猫需要你确认，请回到 Clowder 查看。',
    });
    assert.equal(replay.state, 'accepted');
    assert.equal(network.requests.length, before + 1, 'same request id is idempotent');
  } finally {
    network.restore();
  }
});

test('changing login invalidates old targets, tests and confirmations; UU must confirm again', async () => {
  const f = fixture();
  const { targetRef } = await pairTarget(f);
  const oldOverview = await f.call('inspect');
  const network = fakeWeixinFetch(() => accepted());
  try {
    const test = await f.call('test', {
      targetRef,
      generation: oldOverview.generation,
      requestId: 'uu-test-00000020',
    });
    await f.call('confirm', { testId: test.testId, targetRef, generation: oldOverview.generation });
    f.setToken('token-b');
    await f.setContexts({ 'chat-a': 'ctx-a' });
    const newOverview = await f.call('inspect', { targetRef, generation: oldOverview.generation });
    assert.notEqual(newOverview.generation, oldOverview.generation);
    assert.equal(newOverview.targets.length, 0);
    assert.equal(newOverview.binding.state, 'auth_changed');
    await assert.rejects(
      () =>
        f.call('send', {
          targetRef,
          generation: oldOverview.generation,
          requestId: 'uu-send-00000020',
          text: '【UU 远程】旧授权',
        }),
      /登录已变化|auth_changed/,
    );
  } finally {
    network.restore();
  }
});

test('an ambiguous send is reported as unknown, not accepted, and is not silently duplicated', async () => {
  const f = fixture();
  const { targetRef } = await pairTarget(f);
  const generation = (await f.call('inspect')).generation;
  const network = fakeWeixinFetch(() => {
    throw new TypeError('network dropped after dispatch');
  });
  try {
    const result = await f.call('test', { targetRef, generation, requestId: 'uu-test-00000030' });
    assert.equal(result.state, 'unknown');
    assert.equal(network.requests.length, 1);
    const retry = await f.call('test', { targetRef, generation, requestId: 'uu-test-00000030' });
    assert.equal(retry.testId, result.testId);
    assert.equal(retry.state, 'unknown');
    assert.equal(network.requests.length, 1, 'unknown must not auto-retry the provider');
    const confirmed = await f.call('confirm', { testId: result.testId, targetRef, generation });
    assert.equal(confirmed.state, 'active', 'a user who saw the code can confirm an ambiguous attempt');
  } finally {
    network.restore();
  }
});

test('a stale provider session marks login invalid; a fresh login acknowledgement restores only the same token', async () => {
  const f = fixture();
  const { targetRef } = await pairTarget(f);
  const generation = (await f.call('inspect')).generation;
  const network = fakeWeixinFetch(
    () =>
      new Response(JSON.stringify({ errcode: -14, errmsg: 'session expired' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  );
  try {
    const result = await f.call('test', { targetRef, generation, requestId: 'uu-test-00000040' });
    assert.equal(result.state, 'failed');
    assert.equal(result.reason, 'needs_login');
    let overview = await f.call('inspect', { targetRef, generation });
    assert.equal(overview.loggedIn, false);
    assert.equal(overview.authInvalid, true);
    assert.equal(overview.binding.state, 'needs_login');
    await assert.rejects(
      () => f.call('send', { targetRef, generation, requestId: 'uu-send-00000040', text: '【UU 远程】不应发送' }),
      /登录已失效|needs_login/,
    );
    await acknowledgeNotificationLoginForHost(f.host, 'token-a');
    overview = await f.call('inspect', { targetRef, generation });
    assert.equal(overview.loggedIn, true);
    assert.equal(overview.authInvalid, false);
  } finally {
    network.restore();
  }
});

test('starting a test for B invalidates the test for A, even on a late confirmation', async () => {
  const f = fixture();
  const a = await pairTarget(f);
  const b = await pairTarget(f, 'chat-b', 'ctx-b');
  const { generation } = await f.call('inspect');
  const network = fakeWeixinFetch(accepted);
  try {
    const first = await f.call('test', { generation, targetRef: a.targetRef, requestId: 'request-A' });
    await f.call('test', { generation, targetRef: b.targetRef, requestId: 'request-B' });
    await assert.rejects(f.call('confirm', first), /失效/);
  } finally { network.restore(); }
});

for (const action of ['test', 'send']) {
  test(`late ${action} failure must not invalidate another login`, async () => {
    const f = fixture();
    const { targetRef } = await pairTarget(f);
    const { generation } = await f.call('inspect');
    const network = fakeWeixinFetch(async () => {
      if (action === 'send' && network.requests.length === 1) return accepted();
      f.setToken('token-b');
      await f.call('inspect');
      return new Response(JSON.stringify({ errcode: -14 }));
    });
    try {
      let activeGeneration = generation;
      if (action === 'send') {
        const confirmed = await f.call('confirm', await f.call('test', { generation, targetRef, requestId: 'prepare-1' }));
        activeGeneration = confirmed.generation;
      }
      await f.call(action, { generation: activeGeneration, targetRef, requestId: 'request-1', text: '提醒' });
      assert.equal((await f.call('inspect')).loggedIn, true);
    } finally { network.restore(); }
  });
}

test('expired pairing commands never reach the cat bridge', async () => {
  const f = fixture();
  const p = await f.call('pair-start');
  const result = await consumeNotificationPairing({ storage: f.storage, token: 'token-a', chatId: 'chat-a',
    text: `绑定 ${p.code}`, now: p.expiresAt + 1 });
  assert.deepEqual(result, { consumed: true });
  assert.equal((await f.call('inspect')).targets.length, 0);
});

test('disconnect clears notification authorization while ordinary observation does not create a binding', async () => {
  const f = fixture();
  await f.setContexts({ 'chat-a': 'ctx-a' });
  assert.equal((await consumeNotificationPairingForHost(f.host, { chatId: 'chat-a', text: '你好' })).consumed, false);
  assert.equal((await f.call('inspect')).targets.length, 0);
  await pairTarget(f);
  let overview = await f.call('inspect');
  assert.equal(overview.targets.length, 1);
  const original = globalThis.fetch;
  try {
    const result = await f.actions['weixin.disconnect']!({});
    assert.equal(result.render, 'status');
    f.setToken('');
    overview = await f.call('inspect');
    assert.equal(overview.targets.length, 0);
    assert.equal(overview.loggedIn, false);
  } finally {
    globalThis.fetch = original;
  }
  const logs = JSON.stringify(f.logs);
  assert.equal(logs.includes('token-a'), false);
  assert.equal(logs.includes('chat-a'), false);
});

test('confirming a new target revokes the old target before it can send again', async () => {
  const f = fixture();
  const a = await pairTarget(f, 'chat-a', 'ctx-a');
  await f.setContexts({ 'chat-a': 'ctx-a', 'chat-b': 'ctx-b' });
  const b = await pairTarget(f, 'chat-b', 'ctx-b');
  const { generation } = await f.call('inspect');
  const network = fakeWeixinFetch(() => accepted());
  try {
    const aTest = await f.call('test', { targetRef: a.targetRef, generation, requestId: 'rebind-test-a' });
    const aActive = await f.call('confirm', { testId: aTest.testId, targetRef: a.targetRef, generation });
    assert.equal(aActive.state, 'active');
    assert.equal(typeof aActive.generation, 'string');
    assert.notEqual(aActive.generation, generation, 'confirmation advances the authorization version');
    const sentA = await f.call('send', {
      targetRef: a.targetRef,
      generation: aActive.generation,
      requestId: 'rebind-send-old-a-before',
      text: '【UU 远程】切换前的 A 请求',
    });
    assert.equal(sentA.state, 'accepted');

    const bTest = await f.call('test', {
      targetRef: b.targetRef,
      generation: aActive.generation,
      requestId: 'rebind-test-b',
    });
    assert.equal(
      (await f.call('inspect', { targetRef: a.targetRef, generation: aActive.generation })).binding.state,
      'active',
      'starting a test for another target does not revoke the current target before confirmation',
    );

    const bActive = await f.call('confirm', {
      testId: bTest.testId,
      targetRef: b.targetRef,
      generation: aActive.generation,
    });
    assert.equal(bActive.state, 'active');
    assert.notEqual(bActive.generation, aActive.generation);
    assert.equal(
      (await f.call('inspect', { targetRef: a.targetRef, generation: aActive.generation })).binding.state,
      'auth_changed',
      'the old authorization generation is stale after the switch',
    );
    assert.equal(
      (await f.call('inspect', { targetRef: a.targetRef, generation: bActive.generation })).binding.state,
      'not_confirmed',
      'the old target is not an active confirmation under the new authorization version',
    );

    const before = network.requests.length;
    await assert.rejects(
      () =>
        f.call('send', {
          targetRef: a.targetRef,
          generation: aActive.generation,
          requestId: 'rebind-send-old-a',
          text: '【UU 远程】旧目标不应再发送',
        }),
      /登录已变化|尚未通过测试|auth_changed|not_confirmed/,
    );
    assert.equal(network.requests.length, before, 'revoked authorization must not call WeChat');
    const beforeOldReplay = network.requests.length;
    await assert.rejects(
      () =>
        f.call('send', {
          targetRef: a.targetRef,
          generation: aActive.generation,
          requestId: 'rebind-send-old-a-before',
          text: '【UU 远程】切换前的 A 请求',
        }),
      /登录已变化|auth_changed/,
    );
    assert.equal(network.requests.length, beforeOldReplay, 'an old request id must not become valid again');
    await assert.rejects(
      () => f.call('confirm', { testId: aTest.testId, targetRef: a.targetRef, generation: aActive.generation }),
      /登录已变化|测试已失效|auth_changed|test_invalid/,
    );
    const sent = await f.call('send', {
      targetRef: b.targetRef,
      generation: bActive.generation,
      requestId: 'rebind-send-new-b',
      text: '【UU 远程】新目标已确认',
    });
    assert.equal(sent.state, 'accepted');
    assert.equal(network.requests.at(-1)?.to, 'chat-b');

    const aTestAgain = await f.call('test', {
      targetRef: a.targetRef,
      generation: bActive.generation,
      requestId: 'rebind-test-a-again',
    });
    const aAgain = await f.call('confirm', {
      testId: aTestAgain.testId,
      targetRef: a.targetRef,
      generation: bActive.generation,
    });
    assert.equal(aAgain.state, 'active');
    assert.notEqual(aAgain.generation, bActive.generation);
    await assert.rejects(
      () =>
        f.call('send', {
          targetRef: b.targetRef,
          generation: bActive.generation,
          requestId: 'rebind-send-b-revoked',
          text: '【UU 远程】旧 B 目标不应再发送',
        }),
      /登录已变化|尚未通过测试|auth_changed|not_confirmed/,
    );
    const beforeOldReplayAgain = network.requests.length;
    await assert.rejects(
      () =>
        f.call('send', {
          targetRef: a.targetRef,
          generation: aActive.generation,
          requestId: 'rebind-send-old-a-before',
          text: '【UU 远程】切换前的 A 请求',
        }),
      /登录已变化|auth_changed/,
    );
    assert.equal(network.requests.length, beforeOldReplayAgain);
    const sentAgain = await f.call('send', {
      targetRef: a.targetRef,
      generation: aAgain.generation,
      requestId: 'rebind-send-a-again',
      text: '【UU 远程】重新确认 A 后',
    });
    assert.equal(sentAgain.state, 'accepted');
    assert.equal(network.requests.at(-1)?.to, 'chat-a');
  } finally {
    network.restore();
  }
});

for (const action of ['test', 'send'] as const) {
  for (const [receipt, body, expected] of [
    ['an empty object', '{}', 'accepted'],
    ['server message id without a code', '{"message_id":123}', 'accepted'],
    ['null', 'null', 'unknown'],
    ['an empty array', '[]', 'unknown'],
    ['an unrecognized object', '{"status":"weird"}', 'unknown'],
  ] as const) {
    test(`${action} classifies HTTP 200 with ${receipt} as ${expected} and settles the request`, async () => {
      const f = fixture();
      const { targetRef } = await pairTarget(f);
      let generation = (await f.call('inspect')).generation;
      const network = fakeWeixinFetch(async () => {
        if (action === 'send' && network.requests.length === 1) return accepted();
        return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
      });
      try {
        if (action === 'send') {
          const prepared = await f.call('test', { targetRef, generation, requestId: 'receipt-prepare-test' });
          const active = await f.call('confirm', { testId: prepared.testId, targetRef, generation });
          generation = active.generation;
        }
        const result = await f.call(action, {
          targetRef,
          generation,
          requestId: `receipt-${action}-request`,
          text: '【UU 远程】回执测试',
        });
        assert.equal(result.state, expected);
        const requestsAfterFirst = network.requests.length;
        const retry = await f.call(action, {
          targetRef,
          generation,
          requestId: `receipt-${action}-request`,
          text: '【UU 远程】回执测试',
        });
        assert.equal(retry.state, expected);
        assert.equal(network.requests.length, requestsAfterFirst, 'retrying the same request must not resend');
      } finally {
        network.restore();
      }
    });
  }
}
