import assert from 'node:assert/strict';
import test from 'node:test';
import { DeviceRegistry } from '../src/pairing/devices.ts';
import type { FakeState } from './fake-upstream.ts';
import { call } from './https-client.ts';
import { boot } from './integration-world.ts';

interface TestResponse {
  status: number;
  headers: Record<string, unknown>;
  body: Buffer;
  json: any;
}

function wrapCall(res: Awaited<ReturnType<typeof call>>): TestResponse {
  const isBuf = Buffer.isBuffer(res.body);
  return {
    status: res.status,
    headers: res.headers,
    body: isBuf ? res.body : Buffer.from(JSON.stringify(res.body)),
    json: isBuf ? undefined : res.body,
  };
}

async function withGateway(
  partial: Partial<FakeState>,
  fn: (ctx: {
    client: {
      get: (path: string, headers?: Record<string, string>) => Promise<TestResponse>;
      post: (path: string, body: unknown, headers?: Record<string, string>) => Promise<TestResponse>;
      patch: (path: string, body: unknown, headers?: Record<string, string>) => Promise<TestResponse>;
    };
    deviceKey: string;
    deviceId: string;
    revokeDevice: (id: string) => Promise<void>;
    upstream: Awaited<ReturnType<typeof boot>>['upstream'];
  }) => Promise<void>,
) {
  const b = await boot({
    cats: [],
    labels: [],
    threads: [],
    messages: new Map(),
    executions: [],
    groups: [],
    constellation: { v: 1, generatedAt: Date.now(), allCount: 0, stars: [], waiting: [] },
    cancel: () => ({ status: 200, body: { ok: true, cancelled: true } }),
    ...partial,
  });
  try {
    const devices = new DeviceRegistry(b.storage);
    const { code } = await devices.createPairCode();
    const paired = await call(b.port, 'POST', '/v1/pair', { body: { code, deviceName: 'Test iPhone', platform: 'ios' } });
    const deviceKey = paired.body.deviceKey as string;
    const deviceId = paired.body.deviceId as string;
    assert.ok(deviceKey);
    const revokeDevice = async (id: string) => {
      await b.settings.actions['mobile.revoke']!({ input: { deviceId: id } });
    };
    const client = {
      get: async (path: string, headers?: Record<string, string>) => wrapCall(await call(b.port, 'GET', path, { headers })),
      post: async (path: string, body: unknown, headers?: Record<string, string>) => wrapCall(await call(b.port, 'POST', path, { body, headers })),
      patch: async (path: string, body: unknown, headers?: Record<string, string>) => wrapCall(await call(b.port, 'PATCH', path, { body, headers })),
    };
    await fn({ client, deviceKey, deviceId, revokeDevice, upstream: b.upstream });
  } finally {
    await b.close();
  }
}

const HTML_REF = `work:${'11aa'.repeat(16)}`;
const IMG_REF = `work:${'22bb'.repeat(16)}`;
const VID_REF = `work:${'33cc'.repeat(16)}`;
const TINY_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const FAKE_MP4 = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ', 'utf8');

test('PR2: works list filters (recent, placed, html, image, video), search, video covers, detail & Range 206 streaming', async () => {
  const now = Date.now();
  const coverUrl = `/api/works/cover/image?contentRef=${encodeURIComponent(VID_REF)}&ownerRevision=2&coverRevision=1`;
  const htmlPath = `/api/content-publications/${encodeURIComponent(HTML_REF)}/media/5`;
  const imgPath = `/api/content-publications/${encodeURIComponent(IMG_REF)}/media/1`;
  const vidPath = `/api/content-publications/${encodeURIComponent(VID_REF)}/media/2`;

  const allArtifacts = [
    {
      type: 'widget',
      name: '示例：手机排布稿',
      mime: 'text/html',
      threadId: 'thread_demo_main',
      threadTitle: '示例主线',
      catId: 'opus55',
      createdAt: now - 1000,
      work: { contentRef: HTML_REF, ownerRevision: 5, currentOwnerRevision: 5, committerCatId: 'opus55', versionCreatedAt: now - 1000 },
    },
    {
      type: 'video',
      name: '示例：看图录屏',
      mime: 'video/mp4',
      threadId: 'thread_demo_child',
      threadTitle: '示例施工线',
      catId: 'gemini-neon',
      createdAt: now - 2000,
      work: { contentRef: VID_REF, ownerRevision: 2, currentOwnerRevision: 2, committerCatId: 'gemini-neon', versionCreatedAt: now - 2000 },
    },
    {
      type: 'image',
      name: '示例：海报图',
      mime: 'image/png',
      threadId: 'thread_demo_main',
      threadTitle: '示例主线',
      catId: 'opus55',
      createdAt: now - 3000,
      work: { contentRef: IMG_REF, ownerRevision: 1, currentOwnerRevision: 1, creatorCatId: 'opus55', versionCreatedAt: now - 3000 },
    },
  ];

  const queries: string[] = [];
  await withGateway(
    {
      threads: [
        { id: 'thread_demo_main', title: '示例主线', parentThreadId: null, pinned: false, labels: [], participants: ['opus55'], createdAt: now - 60000, lastActiveAt: now, unreadCount: 0 },
        { id: 'thread_demo_child', title: '示例施工线', parentThreadId: 'thread_demo_main', pinned: false, labels: [], participants: ['gemini-neon'], createdAt: now - 50000, lastActiveAt: now, unreadCount: 0 },
      ],
      cats: [
        { id: 'opus55', name: '示例布偶', model: 'Opus 5.5' },
        { id: 'gemini-neon', name: '示例暹罗', model: 'Gemini 4 Neon' },
      ],
      worksArtifacts: (url) => {
        queries.push(url.search);
        const type = url.searchParams.get('type') ?? 'all';
        const surface = url.searchParams.get('surface');
        if (surface === 'home') return { artifacts: [allArtifacts[0]!], complete: true };
        if (type === 'widget') return { artifacts: [allArtifacts[0]!], complete: true };
        if (type === 'image') return { artifacts: [allArtifacts[2]!], complete: true };
        if (type === 'video') return { artifacts: [allArtifacts[1]!], complete: true };
        return { artifacts: allArtifacts, complete: true };
      },
      workCovers: new Map([
        [`${VID_REF}:2`, { state: 'image', coverRevision: 1, image: { url: coverUrl } }],
      ]),
      publications: new Map([
        [HTML_REF, { asset: { contentRef: HTML_REF, ownerRevision: 5, mediaType: 'text/html' }, currentOwnerRevision: 5, origin: { threadId: 'thread_demo_main', title: '示例：手机排布稿', committerCatId: 'opus55', updatedAt: now - 1000 } }],
        [VID_REF, { asset: { contentRef: VID_REF, ownerRevision: 2, mediaType: 'video/mp4' }, currentOwnerRevision: 2, origin: { threadId: 'thread_demo_child', title: '示例：看图录屏', committerCatId: 'gemini-neon', updatedAt: now - 2000 } }],
      ]),
      media: new Map([
        [htmlPath, { type: 'text/html; charset=utf-8', body: Buffer.from('<!doctype html><html><body><h1>示例稿</h1><p>第一段文字</p></body></html>') }],
        [imgPath, { type: 'image/png', body: TINY_PNG }],
        [vidPath, { type: 'video/mp4', body: FAKE_MP4 }],
        [coverUrl, { type: 'image/png', body: TINY_PNG }],
      ]),
    },
    async ({ client, deviceKey }) => {
      // 1. Default recent list resolves video cover & image thumbnail, ordered newest first.
      const recent = await client.get('/v1/works', { authorization: `Bearer ${deviceKey}` });
      assert.equal(recent.status, 200);
      assert.equal(recent.json.works.length, 3);
      assert.equal(recent.json.works[0].kind, 'html');
      assert.equal(recent.json.works[1].kind, 'video');
      assert.equal(recent.json.works[1].coverSrc, `/v1/media?u=${encodeURIComponent(coverUrl)}`);
      assert.equal(recent.json.works[2].kind, 'image');
      assert.equal(recent.json.works[2].coverSrc, `/v1/media?u=${encodeURIComponent(imgPath)}`);

      // 2. Placed filter maps to surface=home; html filter maps to type=widget.
      const placed = await client.get('/v1/works?filter=placed', { authorization: `Bearer ${deviceKey}` });
      assert.equal(placed.status, 200);
      assert.deepEqual(placed.json.works.map((w: any) => w.contentRef), [HTML_REF]);
      assert.ok(queries.some((q) => q.includes('surface=home')));

      const htmlOnly = await client.get('/v1/works?filter=html', { authorization: `Bearer ${deviceKey}` });
      assert.equal(htmlOnly.status, 200);
      assert.deepEqual(htmlOnly.json.works.map((w: any) => w.contentRef), [HTML_REF]);
      assert.ok(queries.some((q) => q.includes('type=widget')));

      const badFilter = await client.get('/v1/works?filter=unknown', { authorization: `Bearer ${deviceKey}` });
      assert.equal(badFilter.status, 400);

      // 3. Search matches title / threadTitle / cat name.
      const searched = await client.get(`/v1/works?q=${encodeURIComponent('录屏')}`, { authorization: `Bearer ${deviceKey}` });
      assert.equal(searched.status, 200);
      assert.deepEqual(searched.json.works.map((w: any) => w.contentRef), [VID_REF]);

      // 4. Video cover image loads via /v1/media?u=...
      const cover = await client.get(recent.json.works[1].coverSrc, { authorization: `Bearer ${deviceKey}` });
      assert.equal(cover.status, 200);
      assert.deepEqual(cover.body, TINY_PNG);

      // 5. Work detail returns revisions list and contentUrl; version query selects older revision.
      const detail = await client.get(`/v1/works/${encodeURIComponent(HTML_REF)}?revision=3`, { authorization: `Bearer ${deviceKey}` });
      assert.equal(detail.status, 200);
      assert.equal(detail.json.work.ownerRevision, 3);
      assert.equal(detail.json.work.currentOwnerRevision, 5);
      assert.deepEqual(detail.json.work.revisions, [1, 2, 3, 4, 5]);
      assert.equal(detail.json.work.threadId, 'thread_demo_main');

      // 6. Streaming HTML content and Range 206 video content.
      const htmlContent = await client.get(`/v1/works/${encodeURIComponent(HTML_REF)}/content?revision=5`, { authorization: `Bearer ${deviceKey}` });
      assert.equal(htmlContent.status, 200);
      assert.ok(htmlContent.body.toString('utf8').includes('第一段文字'));

      const vidRange = await client.get(`/v1/works/${encodeURIComponent(VID_REF)}/content?revision=2`, {
        authorization: `Bearer ${deviceKey}`,
        range: 'bytes=10-19',
      });
      assert.equal(vidRange.status, 206);
      assert.equal(vidRange.headers['content-range'], `bytes 10-19/${FAKE_MP4.length}`);
      assert.equal(vidRange.body.toString('utf8'), 'abcdefghij');

      // 7. Bad contentRef / revision rejected with 400.
      const badRef = await client.get('/v1/works/not-a-work', { authorization: `Bearer ${deviceKey}` });
      assert.equal(badRef.status, 400);
    },
  );
});

test('PR2: work annotations stay read-only on open, create on submit, retry once on 409 conflict, and enforce revoke', async () => {
  const now = Date.now();
  await withGateway(
    {
      threads: [
        { id: 'thread_demo_main', title: '示例主线', parentThreadId: null, pinned: false, labels: [], participants: ['opus55'], createdAt: now - 60000, lastActiveAt: now, unreadCount: 0 },
      ],
      cats: [{ id: 'opus55', name: '示例布偶', model: 'Opus 5.5' }],
      publications: new Map([
        [HTML_REF, { asset: { contentRef: HTML_REF, ownerRevision: 5, mediaType: 'text/html' }, currentOwnerRevision: 5, origin: { threadId: 'thread_demo_main', title: '示例稿' } }],
      ]),
      conflictNextAnnotationOnce: new Set(['rev_demo_1']),
    },
    async ({ client, deviceKey, deviceId, revokeDevice, upstream }) => {
      // Opening annotations is strictly read-only: never calls /prepare!
      const before = await client.get(`/v1/works/${encodeURIComponent(HTML_REF)}/annotations?revision=5&threadId=thread_demo_main&kind=html`, {
        authorization: `Bearer ${deviceKey}`,
      });
      assert.equal(before.status, 200);
      assert.equal(before.json.reviewId, null);
      assert.deepEqual(before.json.annotations, []);
      assert.equal(upstream.reviewPrepares.length, 0);

      // Submitting first annotation prepares once, hits forced 409 conflict once, re-reads and succeeds idempotently!
      const created = await client.post(
        `/v1/works/${encodeURIComponent(HTML_REF)}/annotations`,
        {
          revision: 5,
          threadId: 'thread_demo_main',
          kind: 'html',
          quote: '  第一段\n\n   文字  ',
          prefix: '标题后面 ',
          suffix: ' 接着说',
          body: '这里字号稍微大一点',
        },
        { authorization: `Bearer ${deviceKey}` },
      );
      assert.equal(created.status, 201);
      assert.equal(upstream.reviewPrepares.length, 1);
      assert.equal(created.json.annotations.length, 1);
      assert.equal(created.json.annotations[0].index, 1);
      assert.equal(created.json.annotations[0].quote, '第一段 文字');
      assert.equal(created.json.annotations[0].body, '这里字号稍微大一点');

      // Reading back returns the numbered annotation.
      const after = await client.get(`/v1/works/${encodeURIComponent(HTML_REF)}/annotations?revision=5&threadId=thread_demo_main&kind=html`, {
        authorization: `Bearer ${deviceKey}`,
      });
      assert.equal(after.status, 200);
      assert.equal(after.json.annotations.length, 1);
      assert.equal(after.json.annotations[0].index, 1);

      // Revoked device cannot submit annotations.
      await revokeDevice(deviceId);
      const revoked = await client.post(
        `/v1/works/${encodeURIComponent(HTML_REF)}/annotations`,
        { revision: 5, threadId: 'thread_demo_main', kind: 'html', quote: '第一段', body: '越权' },
        { authorization: `Bearer ${deviceKey}` },
      );
      assert.equal(revoked.status, 401);
      assert.equal(upstream.reviewPrepares.length, 1);
    },
  );
});

test('PR2: conversation rename updates host and home; tasks list, detail, rename, accept (human-terminal) and stop work end-to-end', async () => {
  const now = Date.now();
  const vidPath = `/api/content-publications/${encodeURIComponent(VID_REF)}/media/1`;
  const coverUrl = `/api/works/cover/image?contentRef=${encodeURIComponent(VID_REF)}&ownerRevision=1&coverRevision=1`;

  await withGateway(
    {
      threads: [
        { id: 'thread_demo_main', title: '旧标题', parentThreadId: null, pinned: false, labels: [], participants: ['opus55'], createdAt: now - 60000, lastActiveAt: now, unreadCount: 0 },
        { id: 'thread_demo_worker', title: '施工 C', parentThreadId: 'thread_demo_main', pinned: false, labels: [], participants: ['gemini-neon'], createdAt: now - 50000, lastActiveAt: now, unreadCount: 0 },
      ],
      cats: [
        { id: 'opus55', name: '示例布偶', model: 'Opus 5.5' },
        { id: 'gemini-neon', name: '示例暹罗', model: 'Gemini 4 Neon' },
      ],
      tasks: [
        {
          id: 'task_demo_entrusted',
          kind: 'work',
          threadId: 'thread_demo_main',
          title: '手机看图发图',
          ownerCatId: 'gemini-neon',
          status: 'doing',
          why: '聊天里的图和作品卡能看见，输入框能发截图。',
          createdAt: now - 40000,
          updatedAt: now - 1000,
          changeLog: [{ at: now - 20000, summary: '聊天里的图片显示出来，点开放大' }],
          entrustedWork: {
            revision: 3,
            intendedOutcome: '聊天里的图和作品卡能看见，输入框能发截图。',
            executionDelegation: {
              destination: { threadId: 'thread_demo_worker', targetTitle: '施工 C', catId: 'gemini-neon' },
            },
            progress: { summary: '输入框加「+」，从相册选图已完成', nextStep: '真机验证发图与大图放大' },
            closure: { state: 'open' },
          },
        },
        {
          id: 'task_demo_plain',
          kind: 'work',
          threadId: 'thread_demo_main',
          title: '整理参考图',
          ownerCatId: 'opus55',
          status: 'doing',
          why: '把参考图收进目录',
          createdAt: now - 50000,
          updatedAt: now - 5000,
        },
      ],
      ownerReads: new Map([
        [
          'task_demo_entrusted',
          {
            envelope: { revision: 3 },
            brief: {
              outcome: { state: 'known', value: '聊天里的图和作品卡能看见，输入框能发截图。' },
              current: { state: 'doing' },
              verifiedMilestone: { kind: 'artifact_ready' },
              needsMe: { state: 'needed' },
            },
            work: {
              title: '手机看图发图',
              ownerCatId: 'gemini-neon',
              threadId: 'thread_demo_main',
              progress: { summary: '输入框加「+」，从相册选图已完成', nextStep: '真机验证发图与大图放大' },
            },
            execution: { state: 'idle', canConfirmSatisfied: true, binding: { threadId: 'thread_demo_worker', catId: 'gemini-neon' } },
          },
        ],
      ]),
      threadWorks: new Map([
        [
          'thread_demo_worker',
          [
            {
              type: 'video',
              name: '看图 · 真机录屏',
              mime: 'video/mp4',
              threadId: 'thread_demo_worker',
              threadTitle: '施工 C',
              catId: 'gemini-neon',
              createdAt: now - 500,
              work: { contentRef: VID_REF, ownerRevision: 1, currentOwnerRevision: 1, committerCatId: 'gemini-neon', versionCreatedAt: now - 500 },
            },
          ],
        ],
      ]),
      workCovers: new Map([[`${VID_REF}:1`, { state: 'image', coverRevision: 1, image: { url: coverUrl } }]]),
      media: new Map([[vidPath, { type: 'video/mp4', body: FAKE_MP4 }], [coverUrl, { type: 'image/png', body: TINY_PNG }]]),
    },
    async ({ client, deviceKey, upstream }) => {
      // 1. Rename conversation.
      const renamed = await client.patch('/v1/conversations/thread_demo_main', { title: '新对话名字' }, { authorization: `Bearer ${deviceKey}` });
      assert.equal(renamed.status, 200);
      assert.equal(renamed.json.conversation.title, '新对话名字');
      assert.ok(upstream.threadPatches.some((p) => p.threadId === 'thread_demo_main' && p.body.title === '新对话名字'));

      const badRename = await client.patch('/v1/conversations/thread_demo_main', { title: '   ' }, { authorization: `Bearer ${deviceKey}` });
      assert.equal(badRename.status, 400);

      // 2. List tasks for conversation (awaiting_review sorted first).
      const list = await client.get('/v1/conversations/thread_demo_main/tasks', { authorization: `Bearer ${deviceKey}` });
      assert.equal(list.status, 200);
      assert.equal(list.json.tasks.length, 2);
      assert.equal(list.json.tasks[0].id, 'task_demo_entrusted');
      assert.equal(list.json.tasks[0].status, 'awaiting_review');
      assert.equal(list.json.tasks[0].statusLabel, '等你看');
      assert.equal(list.json.tasks[0].targetThreadId, 'thread_demo_worker');

      // 3. Task detail includes steps, produced works (with cover), and canAccept.
      const detail = await client.get('/v1/tasks/task_demo_entrusted', { authorization: `Bearer ${deviceKey}` });
      assert.equal(detail.status, 200);
      assert.equal(detail.json.task.works.length, 1);
      assert.equal(detail.json.task.works[0].contentRef, VID_REF);
      assert.equal(detail.json.task.works[0].coverSrc, `/v1/media?u=${encodeURIComponent(coverUrl)}`);
      assert.ok(detail.json.task.steps.length >= 2);
      assert.equal(detail.json.task.canAccept, true);
      assert.equal(detail.json.task.canStop, true);

      // 4. Rename task.
      const renamedTask = await client.patch('/v1/tasks/task_demo_entrusted', { title: '手机看图发图（完成版）' }, { authorization: `Bearer ${deviceKey}` });
      assert.equal(renamedTask.status, 200);
      assert.equal(renamedTask.json.task.title, '手机看图发图（完成版）');

      // 5. Accept entrusted task -> human-terminal satisfied.
      const accepted = await client.post('/v1/tasks/task_demo_entrusted/accept', {}, { authorization: `Bearer ${deviceKey}` });
      assert.equal(accepted.status, 200);
      assert.equal(accepted.json.task.status, 'done');
      assert.equal(accepted.json.task.canAccept, false);
      assert.equal(upstream.humanTerminals.length, 1);
      assert.equal(upstream.humanTerminals[0].body.decision.state, 'satisfied');
      assert.equal(upstream.humanTerminals[0].body.expectedRevision, 3);

      // 6. Stop plain task -> marks done.
      const stopped = await client.post('/v1/tasks/task_demo_plain/stop', { reason: '先停下' }, { authorization: `Bearer ${deviceKey}` });
      assert.equal(stopped.status, 200);
      assert.equal(stopped.json.task.status, 'done');
    },
  );
});

test('PR2: running entrusted task rejects early accept (409) and stop cancels via human-terminal', async () => {
  const now = Date.now();
  await withGateway(
    {
      threads: [
        { id: 'thread_demo_main', title: '主线', parentThreadId: null, pinned: false, labels: [], participants: ['opus55'], createdAt: now - 60000, lastActiveAt: now, unreadCount: 0 },
      ],
      cats: [{ id: 'opus55', name: '示例布偶', model: 'Opus 5.5' }],
      tasks: [
        {
          id: 'task_demo_running',
          kind: 'work',
          threadId: 'thread_demo_main',
          title: '正在跑的托付',
          ownerCatId: 'opus55',
          status: 'doing',
          createdAt: now - 10000,
          updatedAt: now - 500,
          entrustedWork: { revision: 2, intendedOutcome: '示例', closure: { state: 'open' } },
        },
      ],
      ownerReads: new Map([
        [
          'task_demo_running',
          {
            envelope: { revision: 2 },
            brief: { current: { state: 'doing' } },
            work: { title: '正在跑的托付', ownerCatId: 'opus55', threadId: 'thread_demo_main' },
            execution: { state: 'running', canConfirmSatisfied: false },
          },
        ],
      ]),
    },
    async ({ client, deviceKey, upstream }) => {
      const early = await client.post('/v1/tasks/task_demo_running/accept', {}, { authorization: `Bearer ${deviceKey}` });
      assert.equal(early.status, 409);
      assert.equal(upstream.humanTerminals.length, 0);

      const stopped = await client.post('/v1/tasks/task_demo_running/stop', { reason: '改方案了' }, { authorization: `Bearer ${deviceKey}` });
      assert.equal(stopped.status, 200);
      assert.equal(upstream.humanTerminals.length, 1);
      assert.equal(upstream.humanTerminals[0].body.decision.state, 'cancelled');
      assert.equal(upstream.humanTerminals[0].body.decision.reason, '改方案了');
      assert.equal(upstream.humanTerminals[0].body.expectedRevision, 2);
    },
  );
});
