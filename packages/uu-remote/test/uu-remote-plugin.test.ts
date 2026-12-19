import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { createUuRemotePlugin } from '../runtime/index.js';
import {
  assertSafeExternalHttpsUrl,
  buildDecisionPayload,
  buildDonePayload,
  CLOWDER_PUSH_ICON,
  deliverPush,
  PushMonitor,
  pushIconFor,
  readPushConfigFromValues,
  sendTestPush,
} from '../runtime/notifier.js';
import { SmartPinyinIme } from '../runtime/smart-ime.js';
import { isPushableExecution } from '../runtime/service.js';

const realFetch = globalThis.fetch;
const tempDirs: string[] = [];

beforeEach(() => {
  process.env.CAT_CAFE_API_URL = 'http://127.0.0.1:1';
  process.env.CAT_CAFE_INVOCATION_ID = 'test-invocation';
  process.env.CAT_CAFE_CALLBACK_TOKEN = 'test-token';
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function createMockUpstreamApi() {
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  let proposalPending = true;
  let runtimePending = true;
  const config = new Map<string, string>();
  let configRevision = 1;
  const behavior = { configWriteMode: 'apply' as 'apply' | 'ignore' | 'conflict' };
  const notification = {
    generation: 'generation-1',
    targetRef: 'wt_AAAA',
    label: '微信私聊 · AAAA',
    confirmed: false,
    lastTest: null as null | {
      testId: string;
      code: string;
      targetRef: string;
      generation: string;
      state: string;
      expiresAt: number;
    },
  };

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) : undefined;
    const method = req.method ?? 'GET';
    const url = req.url ?? '/';
    calls.push({ method, url, body });

    const json = (status: number, payload: unknown, extraHeaders: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...extraHeaders });
      res.end(JSON.stringify(payload));
    };

    if (method === 'GET' && url === '/api/session') {
      return json(
        200,
        { userId: 'owner-1', csrfToken: 'upstream-csrf-1' },
        { 'set-cookie': 'cat_cafe_session=sess-1; HttpOnly; SameSite=Strict; Path=/' },
      );
    }

    if (method !== 'GET' && req.headers['x-csrf-token'] !== 'upstream-csrf-1') {
      return json(403, { error: 'Missing upstream CSRF token' });
    }
    if (method !== 'GET' && !/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(String(req.headers.origin ?? ''))) {
      return json(403, { error: 'Capability writes require direct localhost Hub access' });
    }

    if (method === 'GET' && url === '/avatars/ragdoll.svg') {
      res.writeHead(200, { 'content-type': 'image/svg+xml' });
      res.end('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/></svg>');
      return;
    }

    if (method === 'GET' && url === '/api/cats') {
      return json(200, {
        cats: [
          {
            id: 'opus',
            nickname: '布偶猫',
            breed: 'ragdoll',
            avatar: '/avatars/ragdoll.svg',
            roster: { family: 'claude', roles: ['architect'], lead: true, available: true },
          },
          {
            id: 'codex',
            nickname: '缅因猫',
            breed: 'mainecoon',
            roster: { family: 'codex', roles: ['reviewer'], lead: false, available: true },
          },
          {
            id: 'gemini',
            nickname: '暹罗猫',
            breed: 'siamese',
            roster: { family: 'gemini', roles: ['designer'], lead: false, available: true },
          },
          {
            id: 'dot-retired',
            nickname: '停用测试猫',
            breed: 'turkish-van',
            roster: { family: 'other', roles: [], lead: false, available: false },
          },
        ],
      });
    }

    if (method === 'GET' && url.startsWith('/api/threads?')) {
      return json(200, {
        threads: [
          { id: 'thread-1', title: '远程工作台改造', updatedAt: 1700000010000 },
          { id: 'thread-2', title: '日常巡检', updatedAt: 1700000000000 },
          { id: 'thread-wechat-1', title: 'WeChat wxid-test', updatedAt: 1700000020000 },
        ],
      });
    }

    if (method === 'GET' && url === '/api/plugin-manager/plugins/official.connector.weixin') {
      return json(200, {
        plugin: {
          installedVersion: '0.1.0-alpha.10',
          intent: 'enabled',
          live: 'running',
          config: 'ready',
          bindings: [],
        },
      });
    }

    if (
      method === 'POST' &&
      url === '/api/plugins/official.connector.weixin/actions/weixin_reminder/inspect'
    ) {
      const input = (body ?? {}) as Record<string, unknown>;
      let binding: { state: string } | null = null;
      if (typeof input.targetRef === 'string') {
        binding = {
          state:
            input.targetRef !== notification.targetRef
              ? 'target_missing'
              : input.generation !== notification.generation
                ? 'auth_changed'
                : notification.confirmed
                  ? 'active'
                  : 'not_confirmed',
        };
      }
      return json(200, {
        ok: true,
        render: 'text',
        data: {
          text: 'ok',
          result: {
            loggedIn: true,
            authInvalid: false,
            generation: notification.generation,
            targets: [
              {
                targetRef: notification.targetRef,
                label: notification.label,
                shortId: 'AAAA',
                available: true,
              },
            ],
            binding,
            test:
              notification.lastTest && input.testId === notification.lastTest.testId
                ? {
                    state: notification.lastTest.state,
                    expiresAt: notification.lastTest.expiresAt,
                    confirmed: notification.confirmed,
                  }
                : null,
          },
        },
      });
    }

    if (
      method === 'POST' &&
      url === '/api/plugins/official.connector.weixin/actions/weixin_reminder/test'
    ) {
      const input = (body ?? {}) as Record<string, unknown>;
      notification.lastTest = {
        testId: `test-${String(input.requestId ?? 'unknown')}`,
        code: '4242',
        targetRef: String(input.targetRef ?? ''),
        generation: String(input.generation ?? ''),
        state: 'accepted',
        expiresAt: Date.now() + 600_000,
      };
      return json(200, {
        ok: true,
        render: 'text',
        data: { text: 'ok', result: { ...notification.lastTest, state: 'accepted' } },
      });
    }

    if (
      method === 'POST' &&
      url === '/api/plugins/official.connector.weixin/actions/weixin_reminder/confirm'
    ) {
      notification.confirmed = true;
      notification.generation = 'generation-2';
      return json(200, {
        ok: true,
        render: 'text',
        data: {
          text: 'ok',
          result: {
            state: 'active',
            targetRef: notification.targetRef,
            label: notification.label,
            generation: notification.generation,
          },
        },
      });
    }

    if (method === 'GET' && url === '/api/plugin-manager/plugins/official.uu-remote') {
      return json(200, {
        plugin: {
          lifecycleRevision: configRevision,
          configFields: [...config.entries()].map(([key, currentValue]) => ({ key, currentValue })),
        },
      });
    }

    if (
      method === 'POST' &&
      url === '/api/plugin-manager/plugins/official.uu-remote/contributions/configuration'
    ) {
      const input = (body ?? {}) as {
        expectedRevision?: number;
        updates?: Array<{ key: string; value: string | null }>;
      };
      if (behavior.configWriteMode === 'conflict') {
        return json(409, { error: 'settings changed elsewhere' });
      }
      if (behavior.configWriteMode === 'ignore') return json(200, { ok: true });
      if (input.expectedRevision !== configRevision) {
        return json(409, { error: 'settings changed elsewhere' });
      }
      for (const update of input.updates ?? []) {
        if (update.value === null) config.delete(update.key);
        else config.set(update.key, update.value);
      }
      configRevision += 1;
      return json(200, { ok: true });
    }

    if (method === 'GET' && url === '/api/threads/thread-1') {
      return json(200, { id: 'thread-1', title: '远程工作台改造' });
    }

    if (method === 'GET' && url.startsWith('/api/messages?threadId=thread-1')) {
      const longCode = [
        '已完成核心模块拆分：',
        '```ts',
        ...Array.from({ length: 12 }, (_, i) => `const line${i} = ${i};`),
        '```',
      ].join('\n');
      return json(200, {
        messages: [{ id: 'm-1', catId: 'opus', role: 'assistant', content: longCode, timestamp: 1700000005000 }],
        hasMore: false,
        historyPageCursor: null,
      });
    }

    if (method === 'GET' && url === '/api/executions/active?scope=all') {
      return json(200, {
        executions: [
          {
            executionId: 'exec-1',
            invocationId: 'inv-1',
            threadId: 'thread-1',
            catId: 'codex',
            phaseLabel: '正在审查路由与会话边界',
            startedAt: Date.now() - 18_000,
          },
        ],
      });
    }

    if (method === 'GET' && url === '/api/approval-hub/pending') {
      return json(200, {
        items: proposalPending
          ? [
              {
                proposalId: 'prop-1',
                sourceFeatureId: 'F128',
                requesterCatId: 'opus',
                ownerUserId: 'owner-1',
                summary: '申请开启新阶段验证线程',
                detail: { command: 'pnpm --filter @cat-cafe/api test' },
                navigation: { state: 'available', approvalCardRef: { threadId: 'thread-1', messageId: 'm-1' } },
                inlineApprovable: true,
                createdAt: 1700000008000,
              },
            ]
          : [],
      });
    }

    if (method === 'GET' && url.startsWith('/api/concierge/work/decisions')) {
      return json(200, {
        items: [
          ...(runtimePending
            ? [
                {
                  kind: 'approval',
                  decisionRef: 'rt:int-1',
                  runtimeInteraction: { interactionId: 'int-1', requesterCatId: 'opus', createdAt: 1700000009000 },
                },
              ]
            : []),
          {
            kind: 'user_mention',
            userMention: {
              threadId: 'thread-1',
              threadTitle: '远程工作台改造',
              messageId: 'm-mention-1',
              revision: 2,
              catId: 'gemini',
              content: '@你 视觉稿已对齐 DESIGN.md，请确认',
              timestamp: 1700000007000,
              handled: false,
            },
          },
        ],
      });
    }

    if (method === 'GET' && url === '/api/runtime-interactions/int-1') {
      return json(200, {
        interaction: {
          status: runtimePending ? 'pending' : 'answered',
          revision: 1,
          createdAt: 1700000009000,
          cardRef: { threadId: 'thread-1', messageId: 'm-1', blockId: 'b-1' },
          request: {
            interactionId: 'int-1',
            kind: 'approval',
            title: '布偶猫申请执行测试命令',
            command: 'pnpm --filter @cat-cafe/web test',
            owner: { userId: 'owner-1', catId: 'opus', threadId: 'thread-1', invocationId: 'inv-opus' },
            decisions: [
              { id: 'allow', label: '批准执行', outcome: 'accept' },
              { id: 'deny', label: '拒绝', outcome: 'decline' },
            ],
          },
        },
      });
    }

    if (method === 'POST' && url === '/api/routing/preview') {
      return json(200, {
        targetCats: ['opus', 'codex'],
        reason: { kind: 'explicit_mention' },
      });
    }

    if (method === 'POST' && url === '/api/messages') {
      return json(202, { userMessageId: 'msg-user-99' });
    }

    if (method === 'POST' && url === '/api/proposals/prop-1/approve') {
      proposalPending = false;
      return json(200, { status: 'approved', threadId: 'thread-new' });
    }

    if (method === 'POST' && url === '/api/runtime-interactions/int-1/respond') {
      runtimePending = false;
      return json(200, { status: 'answered' });
    }

    if (method === 'POST' && url === '/api/concierge/work/mentions/thread-1/resolve') {
      return json(200, { status: 'resolved' });
    }

    if (method === 'POST' && url === '/api/threads/thread-1/executions/live/exec-1/cancel') {
      return json(200, { cancelled: true });
    }

    return json(404, { error: `Unhandled mock route: ${method} ${url}` });
  });

  return {
    calls,
    config,
    behavior,
    notification,
    async listen() {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      return `http://127.0.0.1:${port}`;
    },
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function jsonFetchSpy(response: unknown = { code: 0 }): {
  fetchImpl: (url: string | URL | Request, init?: RequestInit) => Promise<Response>;
  calls: Array<{ url: string; init?: RequestInit }>;
} {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  return {
    calls,
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify(response), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  };
}

function pushHost(values: Record<string, string>): {
  config: { get: (key: string) => Promise<string | undefined> };
  secrets: { get: (key: string) => Promise<string | undefined> };
  log: () => void;
} {
  const map = new Map(Object.entries(values));
  return {
    config: { get: async (key) => map.get(key) },
    secrets: { get: async (key) => (key === 'pushSecret' ? map.get('pushSecret') : undefined) },
    log: () => {},
  };
}

test('official.uu-remote 0.1.9 rime-ice engine decodes single syllables, novel sentences, apostrophes, and continuous segments', async () => {
  const dataPath = await mkdtemp(join(tmpdir(), 'uu-rime-ice-'));
  tempDirs.push(dataPath);
  const ime = new SmartPinyinIme({ dataPath });
  await ime.ready();
  const cases: Array<[string, string, string]> = [
    ['le', '了', 'le'],
    ['de', '的', 'de'],
    ['shi', '是', 'shi'],
    ['wo', '我', 'wo'],
    ['xian', '先', 'xian'],
    ["xi'an", '西安', "xi'an"],
    ['fangan', '方案', "fang'an"],
    ["fan'gan", '反感', "fan'gan"],
    ['wm', '我们', 'wm'],
    ['wsm', '为什么', 'wsm'],
    ['jxtj', '继续推进', 'jxtj'],
    ['jintianwanshangchishenme', '今天晚上吃什么', "jin'tian'wan'shang'chi'shen'me"],
    ['xianzaihaiyougewenti', '现在还有个问题', "xian'zai'hai'you'ge'wen'ti"],
    ['houxuanciyiranshishuzhede', '候选词依然是竖着的', "hou'xuan'ci'yi'ran'shi'shu'zhe'de"],
  ];
  for (const [input, expectedText, expectedPy] of cases) {
    const result = await ime.query(input);
    assert.equal(result.candidates[0]?.text, expectedText, `${input} #1 candidate should be ${expectedText}`);
    assert.equal(result.displayPinyin, expectedPy, `${input} displayPinyin must stay Latin pinyin (${expectedPy})`);
    assert.doesNotMatch(result.displayPinyin, /[\u4e00-\u9fff]/, 'displayPinyin must never contain Chinese characters');
  }

  // Continuous segmented picking: type "jintianwanshangchishenme", pick "今天" (consume 7), remainder decodes "晚上吃什么"
  const fullBuf = 'jintianwanshangchishenme';
  const step1 = await ime.query(fullBuf);
  const pickJintian = step1.candidates.find((candidate) => candidate.text === '今天');
  assert.ok(pickJintian, 'continuous input offers leading word 今天');
  assert.equal(pickJintian.consume, 7);
  const remBuf = fullBuf.slice(pickJintian.consume);
  const step2 = await ime.query(remBuf);
  assert.equal(step2.candidates[0]?.text, '晚上吃什么');
});

test('official.uu-remote 0.1.9 delivers the four push channel payload contracts', async () => {
  const payload = buildDecisionPayload([
    {
      id: 'decision-1',
      catName: '布偶猫',
      threadTitle: '远程工作台改造',
      summary: '申请执行测试命令',
    },
  ]);

  const wx = jsonFetchSpy({ code: 1000 });
  await deliverPush(
    readPushConfigFromValues(
      {
        pushChannel: 'wxpusher',
        pushTarget: 'UID_one, UID_two',
        pushEvents: 'decisions_and_done',
      },
      'AT_test',
    ),
    payload,
    wx.fetchImpl,
  );
  assert.equal(wx.calls.length, 1);
  assert.equal(wx.calls[0]?.url, 'https://wxpusher.zjiecode.com/api/send/message');
  const wxBody = JSON.parse(String(wx.calls[0]?.init?.body));
  assert.equal(wxBody.appToken, 'AT_test');
  assert.deepEqual(wxBody.uids, ['UID_one', 'UID_two']);
  assert.equal(wxBody.contentType, 3);
  assert.match(wxBody.summary, /猫猫需要你确认/);
  assert.match(wxBody.content, /请回到 Clowder 查看/);
  assert.doesNotMatch(wxBody.content, /布偶猫|远程工作台改造|申请执行测试命令/);

  const ntfy = jsonFetchSpy({});
  await deliverPush(
    readPushConfigFromValues({
      pushChannel: 'ntfy',
      pushTarget: 'https://ntfy.sh/clowder-test',
      uuDeepLink: 'uuremote://',
    }),
    payload,
    ntfy.fetchImpl,
  );
  assert.equal(ntfy.calls.length, 1);
  assert.equal(ntfy.calls[0]?.url, 'https://ntfy.sh/');
  const ntfyHeaders = new Headers(ntfy.calls[0]?.init?.headers);
  for (const [key, value] of ntfyHeaders.entries()) {
    assert.match(key, /^[\x00-\x7f]+$/);
    assert.match(value, /^[\x00-\x7f]+$/);
  }
  const ntfyBody = JSON.parse(String(ntfy.calls[0]?.init?.body));
  assert.equal(ntfyBody.topic, 'clowder-test');
  assert.match(ntfyBody.title, /猫猫需要你确认/);
  assert.equal(ntfyBody.icon, 'https://raw.githubusercontent.com/zts212653/clowder-ai/main/desktop/assets/icon.png');
  assert.equal(ntfyBody.tags, undefined);
  assert.equal(ntfyBody.click, 'uuremote://');
  assert.equal(ntfyBody.actions[0].url, 'uuremote://');
  assert.match(ntfyBody.message, /请回到 Clowder 查看/);
  assert.doesNotMatch(ntfyBody.message, /布偶猫|远程工作台改造|申请执行测试命令/);

  const scTurbo = jsonFetchSpy({ code: 0 });
  await deliverPush(
    readPushConfigFromValues({ pushChannel: 'serverchan3' }, 'sctp12345tAbCd'),
    payload,
    scTurbo.fetchImpl,
  );
  assert.equal(scTurbo.calls[0]?.url, 'https://12345.push.ft07.com/send/sctp12345tAbCd.send');
  const scBody = JSON.parse(String(scTurbo.calls[0]?.init?.body));
  assert.match(scBody.title, /猫猫需要你确认/);
  assert.match(scBody.desp, /请回到 Clowder 查看/);
  assert.doesNotMatch(scBody.desp, /布偶猫|远程工作台改造|申请执行测试命令/);

  const scLegacy = jsonFetchSpy({ code: 0 });
  await deliverPush(readPushConfigFromValues({ pushChannel: 'serverchan3' }, 'SCTlegacy'), payload, scLegacy.fetchImpl);
  assert.equal(scLegacy.calls[0]?.url, 'https://sctapi.ftqq.com/SCTlegacy.send');

  const wecom = jsonFetchSpy({ errcode: 0 });
  await deliverPush(
    readPushConfigFromValues({ pushChannel: 'wecom' }, 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=test-key'),
    payload,
    wecom.fetchImpl,
  );
  assert.equal(wecom.calls[0]?.url, 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=test-key');
  const wecomBody = JSON.parse(String(wecom.calls[0]?.init?.body));
  assert.equal(wecomBody.msgtype, 'markdown');
  assert.match(wecomBody.markdown.content, /猫猫需要你确认/);
  assert.doesNotMatch(wecomBody.markdown.content, /布偶猫|远程工作台改造|申请执行测试命令/);
});

test('push icon follows the cats involved', () => {
  const decision = buildDecisionPayload([
    { id: 'd1', catId: 'dsh-desktop', catName: '鲸鲸', threadTitle: '会话', summary: '确认' },
    { id: 'd2', catId: 'workbuddy', catName: '小布', threadTitle: '会话', summary: '确认' },
  ]);
  assert.match(decision.icon, /\/push-icons\/dsh-desktop\+workbuddy\.jpg$/);
  const done = buildDonePayload({
    catNames: ['鲸鲸', '小布'],
    catIds: ['workbuddy', 'dsh-desktop'],
    threadTitle: '会话',
  });
  assert.match(done.icon, /\/push-icons\/dsh-desktop\+workbuddy\.jpg$/);
  assert.match(pushIconFor(['kimi']), /\/push-icons\/kimi\.jpg$/);
  assert.equal(pushIconFor(['unknown-cat']), CLOWDER_PUSH_ICON);
  assert.equal(pushIconFor([]), CLOWDER_PUSH_ICON);
});

test('official.uu-remote rejects SSRF targets and non-WeCom domains before fetch', async () => {
  const ntfy = readPushConfigFromValues({ pushChannel: 'ntfy', pushTarget: 'https://127.0.0.1:8080/test' });
  const spy = jsonFetchSpy({});
  await assert.rejects(() => deliverPush(ntfy, buildDecisionPayload([]), spy.fetchImpl), /内网|https/);
  assert.equal(spy.calls.length, 0);

  const insecure = readPushConfigFromValues({ pushChannel: 'ntfy', pushTarget: 'http://ntfy.sh/test' });
  await assert.rejects(() => deliverPush(insecure, buildDecisionPayload([]), spy.fetchImpl), /https/);
  assert.equal(spy.calls.length, 0);
  assert.throws(() => assertSafeExternalHttpsUrl('https://169.254.169.254/latest'), /内网|本机/);

  const wecom = readPushConfigFromValues({ pushChannel: 'wecom' }, 'https://evil.example/cgi-bin/webhook/send?key=x');
  await assert.rejects(() => deliverPush(wecom, buildDecisionPayload([]), spy.fetchImpl), /qyapi/);
  assert.equal(spy.calls.length, 0);
});

test('official.uu-remote push monitor: silent baseline, one edge notification, completion once', async () => {
  const decisions = [{ id: 'old', catName: '布偶猫', threadTitle: '旧待办', summary: '旧事项' }];
  let snapshot = { decisions, activeExecutions: [] };
  let now = 1_700_000_000_000;
  const host = pushHost({
    pushChannel: 'ntfy',
    pushTarget: 'https://ntfy.sh/clowder-test',
    pushEvents: 'decisions_and_done',
  });
  const spy = jsonFetchSpy({});
  const monitor = new PushMonitor({
    host,
    service: { snapshotForPush: async () => snapshot },
    fetchImpl: spy.fetchImpl,
    pollIntervalMs: 60_000,
    now: () => now,
  });
  try {
    await monitor.start();
    assert.equal(spy.calls.length, 0, 'first snapshot is silent baseline');

    snapshot = {
      decisions: [...decisions, { id: 'new', catName: '缅因猫', threadTitle: '新待办', summary: '新事项' }],
      activeExecutions: [],
    };
    await monitor.tick();
    assert.equal(spy.calls.length, 1, 'new decision produces exactly one push');
    const body = JSON.parse(String(spy.calls[0]?.init?.body));
    assert.equal(body.title, '猫猫需要你确认');
    assert.match(body.message, /请回到 Clowder 查看/);
    assert.doesNotMatch(JSON.stringify(body), /新事项|新待办|缅因猫/);

    await monitor.tick();
    assert.equal(spy.calls.length, 1, 'unchanged decision is deduplicated');

    snapshot = {
      decisions: [],
      activeExecutions: [{ catName: '布偶猫', threadTitle: '长任务' }],
    };
    await monitor.tick();
    now += 11_000;
    snapshot = { decisions: [], activeExecutions: [] };
    await monitor.tick();
    assert.equal(spy.calls.length, 1, 'completion waits for the quiescence window');
    now += 16_000;
    await monitor.tick();
    assert.equal(spy.calls.length, 2, 'completion notification fires once');
    const doneBody = JSON.parse(String(spy.calls[1]?.init?.body));
    assert.equal(doneBody.title, '猫猫完成了长任务');
    assert.match(doneBody.message, /请回到 Clowder 查看结果/);
    assert.doesNotMatch(JSON.stringify(doneBody), /布偶猫|长任务 · 已完成|刚刚收工/);

    await monitor.tick();
    assert.equal(spy.calls.length, 2, 'completion notification is not repeated');
  } finally {
    monitor.stop();
  }
});

test('official.uu-remote push monitor delivers wechat-personal through the connector bridge, not HTTP', async () => {
  const baseline = [{ id: 'old', catName: '布偶猫', threadTitle: '旧待办', summary: '旧事项' }];
  let snapshot = { decisions: baseline, activeExecutions: [] };
  let now = 1_700_300_000_000;
  const delivered: Array<Record<string, any>> = [];
  const requestIds: string[] = [];
  const host = pushHost({
    pushChannel: 'wechat-personal',
    pushEvents: 'decisions_and_done',
  });
  const monitor = new PushMonitor({
    host,
    service: {
      snapshotForPush: async () => snapshot,
      deliverWechatNotice: async (payload: Record<string, any>, options: { requestId?: string } = {}) => {
        delivered.push(payload);
        requestIds.push(String(options.requestId ?? ''));
        return { sent: true };
      },
    },
    fetchImpl: async () => {
      throw new Error('wechat-personal must not perform an external HTTP fetch');
    },
    pollIntervalMs: 60_000,
    now: () => now,
  });
  try {
    await monitor.start();
    assert.equal(delivered.length, 0, 'first snapshot is silent baseline');
    snapshot = {
      decisions: [...baseline, { id: 'new', catName: '缅因猫', threadTitle: '新待办', summary: '新事项' }],
      activeExecutions: [],
    };
    await monitor.tick();
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0]?.wechatText, '【UU 远程】猫猫需要你确认，请回到 Clowder 查看。');
    assert.doesNotMatch(delivered[0]?.wechatText, /新事项|新待办|缅因猫/);
    assert.match(requestIds[0] ?? '', /^uu-decision-[a-f0-9]{32}$/);
    await monitor.tick();
    assert.equal(delivered.length, 1, 'decision is not repeated');
  } finally {
    monitor.stop();
  }
});

test('single-run completion mode notifies each long task as it finishes', async () => {
  let now = 1_700_200_000_000;
  let snapshot = {
    decisions: [],
    activeExecutions: [
      { executionId: 'run-a', catId: 'dsh-desktop', catName: '鲸鲸', threadId: 't1', threadTitle: '任务A' },
    ],
  };
  const host = pushHost({
    pushChannel: 'ntfy',
    pushTarget: 'https://ntfy.sh/clowder-test',
    pushEvents: 'decisions_and_single_done',
  });
  const spy = jsonFetchSpy({});
  const monitor = new PushMonitor({
    host,
    service: { snapshotForPush: async () => snapshot },
    fetchImpl: spy.fetchImpl,
    pollIntervalMs: 60_000,
    now: () => now,
  });
  try {
    await monitor.start();
    assert.equal(spy.calls.length, 0, 'first snapshot is silent baseline');

    now += 12_000;
    snapshot = {
      decisions: [],
      activeExecutions: [
        { executionId: 'run-a', catId: 'dsh-desktop', catName: '鲸鲸', threadId: 't1', threadTitle: '任务A' },
        { executionId: 'run-b', catId: 'kimi', catName: '墨墨', threadId: 't2', threadTitle: '任务B' },
      ],
    };
    await monitor.tick();
    assert.equal(spy.calls.length, 0, 'both runs are still active');

    now += 12_000;
    snapshot = {
      decisions: [],
      activeExecutions: [
        { executionId: 'run-b', catId: 'kimi', catName: '墨墨', threadId: 't2', threadTitle: '任务B' },
      ],
    };
    await monitor.tick();
    assert.equal(spy.calls.length, 1, 'finished run A produces one push while B keeps running');
    const firstBody = JSON.parse(String(spy.calls[0]?.init?.body));
    assert.equal(firstBody.title, '猫猫完成了长任务');
    assert.doesNotMatch(JSON.stringify(firstBody), /任务A|鲸鲸/);

    now += 12_000;
    snapshot = { decisions: [], activeExecutions: [] };
    await monitor.tick();
    assert.equal(spy.calls.length, 2, 'finished run B produces a second push');
    const secondBody = JSON.parse(String(spy.calls[1]?.init?.body));
    assert.equal(secondBody.title, '猫猫完成了长任务');
    assert.doesNotMatch(JSON.stringify(secondBody), /任务B|墨墨/);

    await monitor.tick();
    assert.equal(spy.calls.length, 2, 'no duplicate pushes');
  } finally {
    monitor.stop();
  }
});

test('official.uu-remote push monitor suppresses events while the user screen is open', async () => {
  let presenceOpen = true;
  let now = 1_700_100_000_000;
  let snapshot = {
    decisions: [{ id: 'old', catName: '布偶猫', threadTitle: '旧待办', summary: '旧事项' }],
    activeExecutions: [],
  };
  const host = pushHost({
    pushChannel: 'ntfy',
    pushTarget: 'https://ntfy.sh/clowder-test',
    pushEvents: 'decisions_and_done',
  });
  const spy = jsonFetchSpy({});
  const monitor = new PushMonitor({
    host,
    service: { snapshotForPush: async () => snapshot },
    displayProbe: async () => ({ supported: true, presence: { anyScreenUnlockedAndOpen: presenceOpen } }),
    fetchImpl: spy.fetchImpl,
    pollIntervalMs: 60_000,
    now: () => now,
  });
  try {
    await monitor.start();
    snapshot = {
      decisions: [{ id: 'new', catName: '缅因猫', threadTitle: '新待办', summary: '新事项' }],
      activeExecutions: [],
    };
    await monitor.tick();
    assert.equal(spy.calls.length, 0, 'decision push is suppressed while the screen is open');
    presenceOpen = false;
    await monitor.tick();
    assert.equal(spy.calls.length, 0, 'a suppressed decision is not replayed after locking');

    now += 11_000;
    snapshot = {
      decisions: [],
      activeExecutions: [{ catName: '布偶猫', threadId: 't-1', threadTitle: '长任务' }],
    };
    await monitor.tick();
    snapshot = { decisions: [], activeExecutions: [] };
    await monitor.tick();
    now += 16_000;
    presenceOpen = true;
    await monitor.tick();
    assert.equal(spy.calls.length, 0, 'done push is suppressed while the screen is open');
    presenceOpen = false;
    await monitor.tick();
    assert.equal(spy.calls.length, 0, 'a suppressed done is not replayed after locking');
  } finally {
    monitor.stop();
  }
});

test('official.uu-remote push monitor sends when locked or local screen is off', async () => {
  let now = 1_700_200_000_000;
  let snapshot = {
    decisions: [{ id: 'old-locked', catName: '布偶猫', threadTitle: '旧待办', summary: '旧事项' }],
    activeExecutions: [],
  };
  const host = pushHost({
    pushChannel: 'ntfy',
    pushTarget: 'https://ntfy.sh/clowder-test',
    pushEvents: 'decisions_and_done',
  });
  const spy = jsonFetchSpy({});
  const monitor = new PushMonitor({
    host,
    service: { snapshotForPush: async () => snapshot },
    displayProbe: async () => ({
      supported: true,
      presence: {
        workstationLocked: true,
        consoleDisplayState: 0,
        uuSessionActive: false,
        anyScreenUnlockedAndOpen: false,
      },
    }),
    fetchImpl: spy.fetchImpl,
    pollIntervalMs: 60_000,
    now: () => now,
  });
  try {
    await monitor.start();
    snapshot = {
      decisions: [{ id: 'new-locked', catName: '缅因猫', threadTitle: '锁屏待办', summary: '锁屏新事项' }],
      activeExecutions: [],
    };
    await monitor.tick();
    assert.equal(spy.calls.length, 1, 'decision sends while locked');

    now += 11_000;
    snapshot = {
      decisions: [],
      activeExecutions: [{ catName: '布偶猫', threadId: 't-locked', threadTitle: '锁屏任务' }],
    };
    await monitor.tick();
    snapshot = { decisions: [], activeExecutions: [] };
    await monitor.tick();
    now += 16_000;
    await monitor.tick();
    assert.equal(spy.calls.length, 2, 'done sends while the local screen is off');
  } finally {
    monitor.stop();
  }
});

test('official.uu-remote done debounce keeps short gaps and cooldown from flooding', async () => {
  let now = 1_700_300_000_000;
  let snapshot = {
    decisions: [],
    activeExecutions: [
      { catName: '布偶猫', threadId: 't-debounce', threadTitle: '分段任务' },
      { catName: '缅因猫', threadId: 't-other', threadTitle: '并行任务' },
    ],
  };
  const host = pushHost({
    pushChannel: 'ntfy',
    pushTarget: 'https://ntfy.sh/clowder-test',
    pushEvents: 'decisions_and_done',
  });
  const spy = jsonFetchSpy({});
  const monitor = new PushMonitor({
    host,
    service: { snapshotForPush: async () => snapshot },
    displayProbe: async () => ({ supported: true, presence: { anyScreenUnlockedAndOpen: false } }),
    fetchImpl: spy.fetchImpl,
    pollIntervalMs: 60_000,
    now: () => now,
  });
  try {
    await monitor.start();
    now += 2_000;
    snapshot = { decisions: [], activeExecutions: [] };
    await monitor.tick();
    now += 8_000;
    await monitor.tick();
    assert.equal(spy.calls.length, 0, 'a gap shorter than 16s must not produce done');

    now += 2_000;
    snapshot = {
      decisions: [],
      activeExecutions: [
        { catName: '布偶猫', threadId: 't-debounce', threadTitle: '分段任务' },
        { catName: '缅因猫', threadId: 't-other', threadTitle: '并行任务' },
      ],
    };
    await monitor.tick();
    snapshot = { decisions: [], activeExecutions: [] };
    await monitor.tick();
    now += 16_000;
    await monitor.tick();
    assert.equal(spy.calls.length, 1, 'the multi-stage run emits exactly one done');

    snapshot = {
      decisions: [],
      activeExecutions: [{ catName: '缅因猫', threadId: 't-other', threadTitle: '并行任务' }],
    };
    await monitor.tick();
    snapshot = { decisions: [], activeExecutions: [] };
    await monitor.tick();
    now += 16_000;
    await monitor.tick();
    assert.equal(spy.calls.length, 1, 'every thread in the completed batch enters the cooldown');
  } finally {
    monitor.stop();
  }
});

test('official.uu-remote filters watcher and foreign-principal executions from done', () => {
  assert.equal(isPushableExecution({ executionKind: 'watcher' }), false);
  assert.equal(isPushableExecution({ executionKind: 'routing_guard' }), false);
  assert.equal(isPushableExecution({ cancelability: { reason: 'foreign_principal' } }), false);
  assert.equal(isPushableExecution({ executionKind: 'primary' }), true);
});

test('official.uu-remote test-push action sends a test notification and reports the channel', async () => {
  const spy = jsonFetchSpy({});
  const host = pushHost({
    pushChannel: 'ntfy',
    pushTarget: 'https://ntfy.sh/clowder-test',
  });
  const message = await sendTestPush(host, spy.fetchImpl);
  assert.match(message, /测试推送已发送至 ntfy/);
  assert.equal(spy.calls.length, 1);

  const plugin = createUuRemotePlugin({ fetchImpl: spy.fetchImpl }).create();
  const result = await plugin.settings(host).actions['uu-remote.test-push']();
  assert.equal(result.render, 'text');
  assert.match(result.data.text, /测试推送已发送至 ntfy/);
  assert.equal(spy.calls.length, 2);
});

test('official.uu-remote has no unconfirmed WeChat test shortcut', async () => {
  const spy = jsonFetchSpy({});
  const host = pushHost({ pushChannel: 'wechat-personal' });
  await assert.rejects(
    () => sendTestPush(host, spy.fetchImpl),
    /带猫出门/,
  );
  assert.equal(spy.calls.length, 0, 'WeChat tests never call an external notify endpoint');
  const plugin = createUuRemotePlugin({ fetchImpl: spy.fetchImpl }).create();
  const result = await plugin.settings(host).actions['uu-remote.test-push']();
  assert.equal(result.render, 'text');
  assert.match(result.data.text, /带猫出门|确认接收微信/);
  assert.equal(spy.calls.length, 0);
});

test('official.uu-remote is a local-archive package with valid PDL console assets', () => {
  const root = '..';
  const manifest = parse(readFileSync(new URL(root + '/plugin.yaml', import.meta.url), 'utf8'));
  assert.equal(manifest.pluginId, 'official.uu-remote');
  assert.equal(manifest.version, JSON.parse(readFileSync(new URL(root + '/package.json', import.meta.url), 'utf8')).version);
  const pdl = readFileSync(new URL(root + '/console/pdl.yaml', import.meta.url), 'utf8');
  assert.match(pdl, /ns: uuRemote/);
  assert.match(pdl, /node: uuRemote\.rotate/);
  assert.match(pdl, /title: 旋转 UU 竖屏/);
  assert.match(pdl, /title: 带猫出门/);
  assert.match(pdl, /icon: uu-remote-guide/);
  assert.doesNotMatch(pdl, /uuRemote\.panel/);
  const css = readFileSync(new URL(root + '/console/components/uu-remote.css', import.meta.url), 'utf8');
  assert.match(css, /--uu-bg-raised:\s*var\(--bg-raised/);
  assert.match(css, /--uu-accent-fg:\s*var\(--accent-fg/);
  const onboardingJs = readFileSync(new URL(root + '/console/components/03-onboarding.js', import.meta.url), 'utf8');
  assert.match(onboardingJs, /onboarding-wechat-test/);
  assert.match(onboardingJs, /plugin:official\.uu-remote\/uu-remote-guide/);
  assert.match(onboardingJs, /data:image\/png;base64,/);
  const onboardingCss = readFileSync(new URL(root + '/console/components/uu-onboarding.css', import.meta.url), 'utf8');
  assert.match(onboardingCss, /\.uu-setup-overlay/);
  const readme = readFileSync(new URL(root + '/README.md', import.meta.url), 'utf8');
  assert.match(readme, /网易 UU 远程/);
  assert.match(readme, /WeChat Personal Connector/);
  assert.match(readme, /0\.1\.31/);
});

test('official.uu-remote serves loopback /remote and PDL activity/IME RPC', async () => {
  const upstreamMock = createMockUpstreamApi();
  const upstreamBase = await upstreamMock.listen();
  const kbdActions: string[] = [];
  const imeQueries: string[] = [];
  const imePicks: string[] = [];
  let kbdClosed = false;
  let kbdVisible = false;

  const configValues = new Map<string, unknown>([
    ['holdToApproveMs', 600],
    ['quickPhrases', '继续推进,跑测试并汇报'],
  ]);

  const plugin = createUuRemotePlugin({
    listenPort: 0,
    upstreamBase,
    sessionSettler: false,
    touchKeyboard: {
      async execute(action: string) {
        kbdActions.push(action);
        if (action === 'show') kbdVisible = true;
        else if (action === 'hide') kbdVisible = false;
        else if (action === 'toggle') kbdVisible = !kbdVisible;
        return {
          ok: true,
          supported: true,
          visible: kbdVisible,
          rect: kbdVisible
            ? { left: 0, top: 1400, right: 1080, bottom: 2340, width: 1080, height: 940 }
            : { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 },
        };
      },
      close() {
        kbdClosed = true;
      },
    },
    smartIme: {
      async ready() {},
      async query(input: string) {
        imeQueries.push(input);
        return { displayPinyin: input, candidates: [{ text: '现在', consume: 7 }] };
      },
      recordPick(text: string) {
        imePicks.push(text);
      },
    },
  }).create();

  const host = {
    pluginInstanceId: 'inst-uu-1',
    external: { endpoint: '', token: '' },
    dataPath: join(tmpdir(), 'uu-remote-unused'),
    config: { get: async (key: string) => configValues.get(key) },
    secrets: { get: async () => undefined },
    storage: {},
    log: () => {},
  };

  const activation = await plugin.start(host);
  try {
    const checkRes = await activation.actions['uu-remote.check']();
    assert.equal(checkRes.ok, true);
    const matchUrl = /http:\/\/127\.0\.0\.1:(\d+)\/remote/.exec(checkRes.message);
    assert.ok(matchUrl, `expected running /remote URL in: ${checkRes.message}`);
    const remotePort = Number(matchUrl[1]);
    const remoteOrigin = `http://127.0.0.1:${remotePort}`;

    // 1. Host header rebinding guard (use node:http since WHATWG fetch strips forbidden Host header)
    const spoofedStatus = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        `${remoteOrigin}/remote`,
        { method: 'GET', headers: { host: 'evil.example:80' } },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.once('error', reject);
      req.end();
    });
    assert.equal(spoofedStatus, 403);

    // 2. Standalone /remote HTML + DESIGN.md CSS & JS
    const pageRes = await realFetch(`${remoteOrigin}/remote`);
    assert.equal(pageRes.status, 200);
    const html = await pageRes.text();
    const csrfMatch = /data-csrf="([^"]+)"/.exec(html);
    assert.ok(csrfMatch?.[1], 'standalone HTML embeds per-boot CSRF token');
    const csrfToken = csrfMatch[1];

    const cssRes = await realFetch(`${remoteOrigin}/remote/app.css`);
    const cssText = await cssRes.text();
    assert.match(cssText, /#fffbf6/i);
    assert.match(cssText, /#b05f45/i);
    assert.match(cssText, /\.top-sheet/);

    // 3. CSRF / Origin guard on POST /remote/api/rpc
    const noCsrfRes = await realFetch(`${remoteOrigin}/remote/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: remoteOrigin },
      body: JSON.stringify({ op: 'dashboard' }),
    });
    assert.equal(noCsrfRes.status, 403);

    const callRpc = async (op: string, payload: Record<string, unknown> = {}) => {
      const res = await realFetch(`${remoteOrigin}/remote/api/rpc`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: remoteOrigin,
          'x-uu-remote-csrf': csrfToken,
        },
        body: JSON.stringify({ op, payload }),
      });
      assert.equal(res.status, 200);
      const parsed = (await res.json()) as { ok: boolean; result: any };
      assert.equal(parsed.ok, true);
      return parsed.result;
    };

    // 4. Dashboard aggregates approvals, runtime interactions, @mentions, active execution, and collapsible code
    const dash = await callRpc('dashboard');
    assert.equal(dash.counts.decisions, 3);
    assert.equal(dash.counts.running, 1);
    assert.equal(dash.activeExecutions[0].catName, '缅因猫');
    assert.equal(dash.activeThread.messages[0].collapsed, true);
    assert.deepEqual(
      dash.cats.map((c: { catId: string }) => c.catId),
      ['opus', 'codex', 'gemini'],
      'disabled cats with roster.available=false must be excluded from composer cats',
    );
    assert.match(dash.cats[0].avatarDataUrl ?? '', /^data:image\/svg\+xml;base64,/);

    const avatarRes = await realFetch(`${remoteOrigin}/remote/api/avatar/opus`);
    assert.equal(avatarRes.status, 200);
    assert.match(avatarRes.headers.get('content-type') ?? '', /^image\/svg\+xml/);

    // 5. Server-truth routing preview + owner message send
    const preview = await callRpc('routing-preview', { threadId: 'thread-1', content: '@布偶猫 继续推进' });
    assert.deepEqual(preview.targetNames, ['布偶猫', '缅因猫']);

    const sent = await callRpc('send', {
      threadId: 'thread-1',
      content: '继续推进',
      clientId: '11111111-2222-4333-8444-555555555555',
    });
    assert.equal(sent.messageId, 'msg-user-99');

    // 6. Decisions: Hub approval + Runtime interaction + @mention resolution + Stop execution
    await callRpc('decide-approval', { proposalId: 'prop-1', sourceFeatureId: 'F128', action: 'approve' });
    await callRpc('respond-runtime', { interactionId: 'int-1', decisionId: 'allow' });
    await callRpc('resolve-mention', { threadId: 'thread-1', expectedMessageId: 'm-mention-1', expectedRevision: 2 });
    await callRpc('stop-execution', {
      threadId: 'thread-1',
      executionId: 'exec-1',
      invocationId: 'inv-1',
      catId: 'codex',
    });

    // 7. Windows 11 touch keyboard RPC
    const kbdShown = await callRpc('touch-keyboard', { action: 'show' });
    assert.equal(kbdShown.visible, true);
    const kbdHidden = await callRpc('touch-keyboard', { action: 'hide' });
    assert.equal(kbdHidden.visible, false);
    assert.deepEqual(kbdActions, ['show', 'hide']);

    const ime = await callRpc('ime-query', { input: 'xianzai' });
    assert.equal(ime.candidates[0].text, '现在');
    assert.deepEqual(imeQueries, ['xianzai']);
    const picked = await callRpc('ime-pick', { text: '现在' });
    assert.equal(picked.ok, true);
    assert.deepEqual(imePicks, ['现在']);

    // 8. Embedded PDL Console webhook (activity + IME RPC; the old panel page is removed)
    const ownerCtx = {
      kind: 'owner-http-request',
      pluginInstanceId: 'inst-uu-1',
      assertCurrent: async () => {},
    };
    const kbdRpcRes = await activation.actions['uu-remote.panel'](
      { request: { method: 'POST', path: 'panel/rpc', body: { op: 'touch-keyboard', payload: { action: 'show' } } } },
      null,
      ownerCtx,
    );
    assert.equal(kbdRpcRes.status, 200);
    const actRes = await activation.actions['uu-remote.panel'](
      { request: { method: 'GET', path: 'activity' } },
      null,
      ownerCtx,
    );
    assert.equal(actRes.status, 200);
  } finally {
    await activation.stop({ reason: 'test-cleanup' });
    assert.equal(kbdClosed, true, 'touchKeyboard worker must be closed on plugin stop');
    await upstreamMock.close();
  }
});

test('official.uu-remote onboarding RPC detects UU, launches the client, and tests WeChat Personal Connector without saving', async () => {
  const upstreamMock = createMockUpstreamApi();
  const upstreamBase = await upstreamMock.listen();
  let display: Record<string, unknown> = {
    supported: true,
    displays: [],
    uuRuntime: { daemonRunning: false, muxProcessActive: false, visibleUuWindows: [] },
    presence: { uuSessionActive: false },
  };
  const launched: string[] = [];
  const wechatMessages: Array<Record<string, any>> = [];
  const install = {
    supported: true,
    platform: 'win32',
    installed: true,
    executable: 'D:\\software\\GameViewer\\GameViewer.exe',
    version: '4.44.0.3919',
    queryError: false,
    source: 'registry',
  };
  const plugin = createUuRemotePlugin({
    listenPort: 0,
    upstreamBase,
    sessionSettler: false,
    pollIntervalMs: 60_000,
    displayProbe: async () => display as never,
    detectUuDesktop: async () => install,
    launchUuDesktop: async (executable: string) => {
      launched.push(executable);
      return { launched: true };
    },
  }).create();
  const config = upstreamMock.config;
  const host = {
    pluginInstanceId: 'inst-onboarding-1',
    external: { endpoint: '', token: '' },
    dataPath: join(tmpdir(), 'uu-remote-onboarding-unused'),
    config: { get: async (key: string) => config.get(key) },
    secrets: { get: async () => undefined },
    storage: {},
    messaging: {
      async send(input: Record<string, any>) {
        wechatMessages.push(input);
        return { messageId: 'msg-wechat-test-1', threadId: input.threadId, revision: 1 };
      },
    },
    log: () => {},
  };
  const activation = await plugin.start(host);
  try {
    const ownerCtx = {
      kind: 'owner-http-request',
      pluginInstanceId: host.pluginInstanceId,
      assertCurrent: async () => {},
    };
    const rpc = async (op: string, payload: Record<string, unknown> = {}) => {
      const result = await activation.actions['uu-remote.panel'](
        { request: { method: 'POST', path: 'panel/rpc', body: { op, payload } } },
        null,
        ownerCtx,
      );
      const chunks: Buffer[] = [];
      for await (const chunk of result.body as AsyncIterable<Buffer | string>) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      return { status: result.status, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
    };

    const initial = await rpc('onboarding-status');
    assert.equal(initial.status, 200);
    assert.equal(initial.body.ok, true);
    assert.equal(initial.body.result.uuInstalled, true);
    assert.equal(initial.body.result.uuRunning, false);
    assert.equal(initial.body.result.currentStep, 1);
    assert.equal(initial.body.result.pushConfigured, false);
    assert.equal(initial.body.result.wechatPersonal?.ready, false);
    assert.equal(initial.body.result.wechatPersonal?.installed, true);
    assert.equal(initial.body.result.wechatPersonal?.capability, 'supported');
    assert.equal(initial.body.result.wechatPersonal?.loggedIn, true);
    assert.equal(initial.body.result.wechatPersonal?.targets.length, 1);
    assert.equal(initial.body.result.wechatPersonal?.binding.state, 'off');

    const launch = await rpc('onboarding-launch-uu');
    assert.equal(launch.body.result.launched, true);
    assert.deepEqual(launched, ['D:\\software\\GameViewer\\GameViewer.exe']);

    display = {
      supported: true,
      displays: [{ isGameViewer: true, attachedToDesktop: true }],
      uuRuntime: { daemonRunning: true, muxProcessActive: false, visibleUuWindows: [] },
      presence: { uuSessionActive: true },
    };
    const connected = await rpc('onboarding-status', { force: true });
    assert.equal(connected.body.result.uuRunning, true);
    assert.equal(connected.body.result.uuSessionActive, true);
    assert.equal(connected.body.result.currentStep, 3);

    const again = await rpc('onboarding-launch-uu');
    assert.equal(again.body.result.alreadyRunning, true);
    assert.equal(launched.length, 1);

    const inspect = await rpc('onboarding-wechat-inspect');
    assert.equal(inspect.body.result.ready, false);
    const target = inspect.body.result.targets[0];
    assert.equal(target.targetRef, 'wt_AAAA');
    const testPush = await rpc('onboarding-wechat-test', {
      targetRef: target.targetRef,
      generation: target.generation,
      requestId: 'uu-test-integration-1',
    });
    assert.equal(testPush.status, 200);
    assert.equal(testPush.body.ok, true);
    assert.equal(testPush.body.result.state, 'accepted');
    assert.equal(testPush.body.result.code, '4242');
    assert.equal(testPush.body.result.targetRef, 'wt_AAAA');
    assert.equal(wechatMessages.length, 0, 'the new path never writes a normal Clowder conversation');
    assert.equal(config.get('pushChannel'), undefined, 'sending a test must not enable reminders');
    assert.equal(config.get('pushSecret'), undefined);
    assert.equal(config.get('wechatThread'), undefined);

    const confirmed = await rpc('onboarding-wechat-confirm', {
      editFence: inspect.body.result.editFence,
      testId: testPush.body.result.testId,
      targetRef: target.targetRef,
      generation: target.generation,
      preferences: { timing: 'leaving', confirmations: true, mentions: false, done: true },
    });
    assert.equal(confirmed.body.ok, true);
    assert.equal(confirmed.body.result.state, 'saved');
    assert.equal(config.get('pushChannel'), 'wechat-personal');
    assert.equal(config.get('wechatTargetRef'), 'wt_AAAA');
    assert.equal(config.get('wechatTargetGeneration'), 'generation-2');
    assert.equal(config.get('wechatTargetLabel'), '微信私聊 · AAAA');
    assert.equal(config.get('pushTiming'), 'leaving');
    assert.equal(config.get('pushOnConfirmations'), 'true');
    assert.equal(config.get('pushOnMentions'), 'false');
    assert.equal(config.get('pushOnDone'), 'true');
    assert.equal(config.get('wechatThread'), undefined, 'never stores a conversation id');
    const savedStatus = await rpc('onboarding-status', { force: true });
    assert.equal(savedStatus.body.result.pushConfigured, true);
    assert.equal(savedStatus.body.result.wechatPersonal.ready, true);
    assert.equal(savedStatus.body.result.wechatPersonal.binding.state, 'active');
    assert.equal(savedStatus.body.result.wechatPersonal.binding.generation, 'generation-2');
    assert.equal(savedStatus.body.result.wechatPersonal.targets.length, 1);
    assert.equal(
      savedStatus.body.result.wechatPersonal.timingKnown,
      false,
      'missing screen-presence data is exposed so the UI can show the always-on fallback',
    );
    assert.equal(wechatMessages.length, 0);

    upstreamMock.behavior.configWriteMode = 'ignore';
    const editFence = savedStatus.body.result.wechatPersonal.editFence;
    const pendingSave = await rpc('onboarding-wechat-save-preferences', {
      editFence,
      timing: 'always',
      confirmations: true,
      mentions: false,
      done: true,
    });
    assert.equal(pendingSave.body.ok, true);
    assert.equal(pendingSave.body.result.state, 'pending', 'a write without readback is not success');
    assert.equal(config.get('pushTiming'), 'leaving', 'pending save performed no optimistic write locally');
    const pendingCheck = await rpc('onboarding-wechat-recheck-save', {
      editFence,
      generation: 'generation-2',
      targetRef: target.targetRef,
      expect: 'on',
      expectedPreferences: { timing: 'always', confirmations: true, mentions: false, done: true },
    });
    assert.equal(
      pendingCheck.body.result.state,
      'pending',
      'recheck compares preferences, not just the still-correct recipient',
    );

    upstreamMock.behavior.configWriteMode = 'conflict';
    const conflictSave = await rpc('onboarding-wechat-save-preferences', {
      editFence,
      timing: 'always',
      confirmations: true,
      mentions: false,
      done: true,
    });
    assert.equal(conflictSave.body.result.state, 'conflict');
    assert.equal(config.get('pushTiming'), 'leaving');

    upstreamMock.behavior.configWriteMode = 'apply';
    const retriedSave = await rpc('onboarding-wechat-save-preferences', {
      editFence,
      timing: 'always',
      confirmations: true,
      mentions: false,
      done: true,
    });
    assert.equal(retriedSave.body.result.state, 'saved');
    const checked = await rpc('onboarding-wechat-recheck-save', {
      editFence, targetRef: target.targetRef, generation: 'generation-2', expect: 'on',
      expectedPreferences: { timing: 'always', confirmations: true, mentions: false, done: true },
    });
    assert.equal(checked.body.result.state, 'saved');
    const staleClose = await rpc('onboarding-wechat-disable', { editFence });
    assert.equal(staleClose.body.result.state, 'conflict');
    assert.equal(config.get('pushChannel'), 'wechat-personal');
    const latest = checked.body.result.overview.editFence;
    const closed = await rpc('onboarding-wechat-disable', { editFence: latest });
    assert.equal(closed.body.result.state, 'saved');
    assert.equal(config.get('pushChannel'), 'off');
    assert.equal(config.get('pushTiming'), 'always');
    assert.equal(config.get('pushOnMentions'), 'false');
  } finally {
    await activation.stop({ reason: 'test-cleanup' });
    await upstreamMock.close();
  }
});

test('owner panel → private gateway → Clowder services: paired actions, restart and revocation', async () => {
  const upstream = createMockUpstreamApi();
  const upstreamBase = await upstream.listen();
  const dataPath = await mkdtemp(join(tmpdir(), 'uu-access-e2e-'));
  tempDirs.push(dataPath);
  const host = {
    pluginInstanceId: 'gateway-test',
    dataPath,
    log() {},
    config: { get: async () => undefined },
    secrets: { get: async () => undefined },
    storage: {},
  };
  // Only the interface enumerator is replaced. The panel, HTTP servers and workspace are real.
  const start = () =>
    createUuRemotePlugin({
      upstreamBase,
      listenPort: 0,
      sessionSettler: false,
      platform: 'linux',
      accessProviders: { lan: () => [{ name: 'test-only', address: '127.0.0.1' }] },
    })
      .create()
      .start(host);
  const reserve = createServer();
  await new Promise<void>((r) => reserve.listen(0, '127.0.0.1', r));
  const address = reserve.address();
  assert.ok(address && typeof address !== 'string');
  await new Promise<void>((r) => reserve.close(() => r()));
  let active = await start();
  try {
    async function panel(op: string, payload = {}) {
      const response = await active.actions['uu-remote.panel'](
        { request: { method: 'POST', path: 'panel/rpc', body: { op: 'access-' + op, payload } } },
        null,
        { kind: 'owner-http-request', pluginInstanceId: host.pluginInstanceId, assertCurrent() {} },
      );
      let raw = '';
      for await (const chunk of response.body) raw += chunk;
      const result = JSON.parse(raw);
      assert.equal(result.error, undefined);
      return result.result;
    }
    await panel('configure', { port: address.port });
    const { origin } = await panel('start', { kind: 'lan', address: '127.0.0.1', confirmed: true });
    assert.equal(origin, 'http://127.0.0.1:' + address.port);
    const { code } = await panel('pair');
    const pair = await realFetch(origin + '/api/pair', {
      method: 'POST',
      headers: { origin },
      body: JSON.stringify({ code }),
    });
    assert.equal(pair.status, 200);
    const cookie = pair.headers.get('set-cookie')!.split(';')[0];
    const { deviceId } = await pair.json();
    const page = async () =>
      (await (await realFetch(origin + '/', { headers: { cookie } })).text()).match(/data-csrf="([^"]+)"/)![1];
    let csrf = await page();
    const post = (op: string, payload = {}) =>
      realFetch(origin + '/remote/api/rpc', {
        method: 'POST',
        headers: { origin, cookie, 'x-uu-remote-csrf': csrf },
        body: JSON.stringify({ op, payload }),
      });
    async function rpc(op: string, payload = {}) {
      const res = await post(op, payload);
      assert.equal(res.status, 200, op);
      return (await res.json()).result;
    }
    const dashboard = await rpc('dashboard');
    assert.deepEqual(dashboard.server, { state: 'paired' });
    assert.equal(dashboard.counts.decisions, 3);
    assert.equal(dashboard.counts.running, 1);
    assert.equal((await post('access-stop')).status, 403);
    assert.equal((await post('touch-keyboard')).status, 403);
    assert.equal((await post('onboarding-wechat-login-start')).status, 403);
    assert.equal(
      (
        await rpc('send', {
          threadId: 'thread-1',
          content: '远程验证',
          clientId: '11111111-2222-4333-8444-555555555555',
        })
      ).messageId,
      'msg-user-99',
    );
    await rpc('decide-approval', { proposalId: 'prop-1', sourceFeatureId: 'F128', action: 'approve' });
    await rpc('respond-runtime', { interactionId: 'int-1', decisionId: 'allow' });
    await rpc('resolve-mention', { threadId: 'thread-1', expectedMessageId: 'm-mention-1', expectedRevision: 2 });
    await rpc('stop-execution', { threadId: 'thread-1', executionId: 'exec-1', invocationId: 'inv-1', catId: 'codex' });
    await active.stop();
    active = await start();
    assert.equal((await panel('status')).origin, origin);
    assert.equal((await post('dashboard')).status, 403);
    csrf = await page();
    await rpc('dashboard');
    await panel('revoke', { id: deviceId });
    assert.equal((await post('dashboard')).status, 401);
    assert.equal((await panel('stop')).active, false);
  } finally {
    await active.stop();
    await upstream.close();
  }
});
