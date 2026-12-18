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
const DECISION_ID_1 = '11111111-1111-4111-8111-111111111111';
const DECISION_ID_2 = '22222222-2222-4222-8222-222222222222';
const TINY_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const FAKE_MP4 = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ', 'utf8');

test('PR2: works filters, HTML via /api/works/command (read & read-body across revisions), media via content-publications + Range 206', async () => {
  const now = Date.now();
  const coverUrl = `/api/works/cover/image?contentRef=${encodeURIComponent(VID_REF)}&ownerRevision=2&coverRevision=1`;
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
      // Real host rejects HTML on /api/content-publications/* with 400 invalid_media; HTML lives on /api/works/command.
      htmlWorks: new Map([
        [
          HTML_REF,
          {
            title: '示例：手机排布稿',
            threadId: 'thread_demo_main',
            currentOwnerRevision: 5,
            committerCatId: 'opus55',
            updatedAt: now - 1000,
            revisions: {
              3: { title: '示例：手机排布稿（第3版）', html: '<!doctype html><html><body><h1>第三版</h1></body></html>' },
              5: { title: '示例：手机排布稿', html: '<!doctype html><html><body><h1>示例稿</h1><p>第一段文字</p></body></html>' },
            },
          },
        ],
      ]),
      publications: new Map([
        [VID_REF, { asset: { contentRef: VID_REF, ownerRevision: 2, mediaType: 'video/mp4' }, currentOwnerRevision: 2, origin: { threadId: 'thread_demo_child', title: '示例：看图录屏', committerCatId: 'gemini-neon', updatedAt: now - 2000 } }],
        [IMG_REF, { asset: { contentRef: IMG_REF, ownerRevision: 1, mediaType: 'image/png' }, currentOwnerRevision: 1, origin: { threadId: 'thread_demo_main', title: '示例：海报图', creatorCatId: 'opus55', updatedAt: now - 3000 } }],
      ]),
      media: new Map([
        [imgPath, { type: 'image/png', body: TINY_PNG }],
        [vidPath, { type: 'video/mp4', body: FAKE_MP4 }],
        [coverUrl, { type: 'image/png', body: TINY_PNG }],
      ]),
    },
    async ({ client, deviceKey, upstream }) => {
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

      // 5. HTML detail & content use /api/works/command (both with explicit threadId+kind AND revision switch).
      const detailV3 = await client.get(
        `/v1/works/${encodeURIComponent(HTML_REF)}?revision=3&threadId=thread_demo_main&kind=html`,
        { authorization: `Bearer ${deviceKey}` },
      );
      assert.equal(detailV3.status, 200);
      assert.equal(detailV3.json.work.ownerRevision, 3);
      assert.equal(detailV3.json.work.currentOwnerRevision, 5);
      assert.equal(detailV3.json.work.title, '示例：手机排布稿（第3版）');
      assert.deepEqual(detailV3.json.work.revisions, [1, 2, 3, 4, 5]);
      assert.equal(detailV3.json.work.threadId, 'thread_demo_main');
      assert.ok(detailV3.json.work.contentUrl.includes('kind=html'));

      const htmlV3 = await client.get(detailV3.json.work.contentUrl, { authorization: `Bearer ${deviceKey}` });
      assert.equal(htmlV3.status, 200);
      assert.ok(htmlV3.body.toString('utf8').includes('第三版'));

      // Also verify bare URL without threadId/kind still resolves via cached/discovered HTML command path.
      const htmlV5 = await client.get(`/v1/works/${encodeURIComponent(HTML_REF)}/content?revision=5`, { authorization: `Bearer ${deviceKey}` });
      assert.equal(htmlV5.status, 200);
      assert.ok(htmlV5.body.toString('utf8').includes('第一段文字'));
      assert.ok(upstream.workCommands.some((c) => c.command?.action === 'read' && c.command?.reference?.ownerRevision === 3));
      assert.ok(upstream.workCommands.some((c) => c.command?.action === 'read-body' && c.command?.reference?.ownerRevision === 5));
      // HTML must never succeed through /api/content-publications media reads.
      assert.equal(upstream.mediaReads.some((p) => p.includes(encodeURIComponent(HTML_REF))), false);

      // 6. Video & image continue streaming through /api/content-publications with Range 206.
      const vidDetail = await client.get(`/v1/works/${encodeURIComponent(VID_REF)}?revision=2&threadId=thread_demo_child&kind=video`, {
        authorization: `Bearer ${deviceKey}`,
      });
      assert.equal(vidDetail.status, 200);
      assert.equal(vidDetail.json.work.kind, 'video');

      const vidRange = await client.get(`/v1/works/${encodeURIComponent(VID_REF)}/content?revision=2&kind=video`, {
        authorization: `Bearer ${deviceKey}`,
        range: 'bytes=10-19',
      });
      assert.equal(vidRange.status, 206);
      assert.equal(vidRange.headers['content-range'], `bytes 10-19/${FAKE_MP4.length}`);
      assert.equal(vidRange.body.toString('utf8'), 'abcdefghij');

      // 7. Bad contentRef rejected with 400.
      const badRef = await client.get('/v1/works/not-a-work', { authorization: `Bearer ${deviceKey}` });
      assert.equal(badRef.status, 400);
    },
  );
});

test('PR2: HTML work opened directly without prior listWorks call falls back cleanly from 400 invalid_media to /api/works/command', async () => {
  const now = Date.now();
  await withGateway(
    {
      threads: [
        { id: 'thread_demo_main', title: '主线', parentThreadId: null, pinned: false, labels: [], participants: ['opus55'], createdAt: now - 60000, lastActiveAt: now, unreadCount: 0 },
      ],
      worksArtifacts: () => ({
        artifacts: [
          {
            type: 'widget',
            name: '卡片入口 HTML',
            mime: 'text/html',
            threadId: 'thread_demo_main',
            createdAt: now,
            work: { contentRef: HTML_REF, ownerRevision: 2, currentOwnerRevision: 2 },
          },
        ],
        complete: true,
      }),
      htmlWorks: new Map([
        [
          HTML_REF,
          {
            title: '卡片入口 HTML',
            threadId: 'thread_demo_main',
            currentOwnerRevision: 2,
            revisions: { 2: { html: '<h1>直接从卡片点开</h1>' } },
          },
        ],
      ]),
    },
    async ({ client, deviceKey }) => {
      // Simulate opening directly from a conversation work card without ever hitting /v1/works first.
      const detail = await client.get(`/v1/works/${encodeURIComponent(HTML_REF)}?revision=2`, {
        authorization: `Bearer ${deviceKey}`,
      });
      assert.equal(detail.status, 200);
      assert.equal(detail.json.work.kind, 'html');
      assert.equal(detail.json.work.title, '卡片入口 HTML');

      const body = await client.get(`/v1/works/${encodeURIComponent(HTML_REF)}/content?revision=2`, {
        authorization: `Bearer ${deviceKey}`,
      });
      assert.equal(body.status, 200);
      assert.ok(body.body.toString('utf8').includes('直接从卡片点开'));
    },
  );
});

test('PR2: search returning empty first 5 pages reports complete=false with nextCursor so client can keep searching', async () => {
  await withGateway(
    {
      worksArtifacts: (url) => {
        const page = Number(url.searchParams.get('cursor') ?? '1');
        const ref = `work:${String(page).repeat(64)}`;
        return {
          artifacts: [
            {
              type: 'widget',
              name: page === 6 ? 'Jasper Design Doc' : `Older ${page}`,
              mime: 'text/html',
              threadId: 'thread_demo_main',
              createdAt: 1000 + page,
              work: { contentRef: ref, ownerRevision: 1, currentOwnerRevision: 1 },
            },
          ],
          ...(page < 6 ? { nextCursor: String(page + 1) } : {}),
          complete: page === 6,
        };
      },
    },
    async ({ client, deviceKey }) => {
      const p1 = await client.get('/v1/works?q=jasper', { authorization: `Bearer ${deviceKey}` });
      assert.equal(p1.status, 200);
      assert.deepEqual(p1.json.works, []);
      assert.equal(p1.json.complete, false);
      assert.equal(p1.json.nextCursor, '6');

      const p2 = await client.get('/v1/works?q=jasper&cursor=6', { authorization: `Bearer ${deviceKey}` });
      assert.equal(p2.status, 200);
      assert.equal(p2.json.works.length, 1);
      assert.equal(p2.json.works[0].title, 'Jasper Design Doc');
      assert.equal(p2.json.complete, true);
    },
  );
});

test('PR2: annotations stay read-only on open, replay identical retries idempotently, reject edited operationId reuse, retry revision_conflict, and enforce revoke', async () => {
  const now = Date.now();
  await withGateway(
    {
      threads: [
        { id: 'thread_demo_main', title: '示例主线', parentThreadId: null, pinned: false, labels: [], participants: ['opus55'], createdAt: now - 60000, lastActiveAt: now, unreadCount: 0 },
      ],
      cats: [{ id: 'opus55', name: '示例布偶', model: 'Opus 5.5' }],
      htmlWorks: new Map([
        [
          HTML_REF,
          {
            title: '示例稿',
            threadId: 'thread_demo_main',
            currentOwnerRevision: 5,
            revisions: { 5: { html: '<p>第一段 文字</p>' } },
          },
        ],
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

      const firstPayload = {
        revision: 5,
        threadId: 'thread_demo_main',
        kind: 'html',
        quote: '  第一段\n\n   文字  ',
        prefix: '标题后面 ',
        suffix: ' 接着说',
        body: '这里字号稍微大一点',
        operationId: 'op-retry-1',
      };

      // 1. First submit prepares once, hits forced 409 revision_conflict once, refreshes and succeeds (201).
      const created = await client.post(
        `/v1/works/${encodeURIComponent(HTML_REF)}/annotations`,
        firstPayload,
        { authorization: `Bearer ${deviceKey}` },
      );
      assert.equal(created.status, 201);
      assert.equal(upstream.reviewPrepares.length, 1);
      assert.equal(created.json.annotations.length, 1);
      assert.equal(created.json.annotations[0].index, 1);
      assert.equal(created.json.annotations[0].quote, '第一段 文字');
      assert.equal(created.json.annotations[0].body, '这里字号稍微大一点');

      // 2. Retry of the EXACT same payload + operationId after a lost response must replay cleanly (200), NOT 409!
      const replayed = await client.post(
        `/v1/works/${encodeURIComponent(HTML_REF)}/annotations`,
        firstPayload,
        { authorization: `Bearer ${deviceKey}` },
      );
      assert.equal(replayed.status, 200);
      assert.equal(replayed.json.replayed, true);
      assert.equal(replayed.json.annotations.length, 1);
      assert.equal(replayed.json.annotation.id, created.json.annotation.id);

      // 3. Reusing the SAME operationId with MODIFIED content must fail closed with 409 operation_reused.
      const reused = await client.post(
        `/v1/works/${encodeURIComponent(HTML_REF)}/annotations`,
        { ...firstPayload, body: '改成另一句话了' },
        { authorization: `Bearer ${deviceKey}` },
      );
      assert.equal(reused.status, 409);
      assert.equal(reused.json.code, 'operation_reused');

      // 4. Modified content with a FRESH operationId succeeds as annotation #2.
      const second = await client.post(
        `/v1/works/${encodeURIComponent(HTML_REF)}/annotations`,
        { ...firstPayload, body: '改成另一句话了', operationId: 'op-retry-2' },
        { authorization: `Bearer ${deviceKey}` },
      );
      assert.equal(second.status, 201);
      assert.equal(second.json.annotations.length, 2);

      // 5. Revoked device cannot submit annotations.
      await revokeDevice(deviceId);
      const revoked = await client.post(
        `/v1/works/${encodeURIComponent(HTML_REF)}/annotations`,
        { revision: 5, threadId: 'thread_demo_main', kind: 'html', quote: '第一段', body: '越权', operationId: 'op-revoked' },
        { authorization: `Bearer ${deviceKey}` },
      );
      assert.equal(revoked.status, 401);
    },
  );
});

test('PR2: tasks attribute works strictly per task, parse real TaskChangeEntry, enforce revision binding, and never mark non-stoppable ordinary tasks done', async () => {
  const now = Date.now();
  const vidPath = `/api/content-publications/${encodeURIComponent(VID_REF)}/media/1`;
  const imgPath = `/api/content-publications/${encodeURIComponent(IMG_REF)}/media/1`;
  const coverUrl = `/api/works/cover/image?contentRef=${encodeURIComponent(VID_REF)}&ownerRevision=1&coverRevision=1`;

  const tasks: any[] = [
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
      // Real host `TaskChangeEntry` structure (`packages/shared/src/types/task.ts:199`).
      changeLog: [
        { at: now - 25000, by: 'gemini-neon', changes: [{ field: 'status', from: 'todo', to: 'doing' }] },
        { at: now - 15000, by: 'gemini-neon', changes: [{ field: 'result', from: null, to: '聊天里的图片显示出来，点开放大' }] },
      ],
      entrustedWork: {
        revision: 3,
        intendedOutcome: '聊天里的图和作品卡能看见，输入框能发截图。',
        artifactRefs: [VID_REF],
        executionDelegation: {
          destination: { threadId: 'thread_demo_worker', targetTitle: '施工 C', catId: 'gemini-neon' },
        },
        progress: { summary: '输入框加「+」，从相册选图已完成', nextStep: '真机验证发图与大图放大' },
        closure: { state: 'open' },
      },
    },
    {
      id: 'task_demo_sibling',
      kind: 'work',
      threadId: 'thread_demo_main',
      title: '同线另一件事（尚无产出）',
      ownerCatId: 'gemini-neon',
      status: 'doing',
      why: '共用施工 C 线程但还没交作品',
      createdAt: now - 45000,
      updatedAt: now - 2000,
      entrustedWork: {
        revision: 1,
        intendedOutcome: '共用线程的独立任务',
        artifactRefs: [],
        executionDelegation: {
          destination: { threadId: 'thread_demo_worker', targetTitle: '施工 C', catId: 'gemini-neon' },
        },
        closure: { state: 'open' },
      },
    },
    {
      id: 'task_demo_plain_nowait',
      kind: 'work',
      threadId: 'thread_demo_main',
      title: '普通进行中任务（无等待）',
      ownerCatId: 'opus55',
      status: 'doing',
      why: '整理参考图',
      createdAt: now - 50000,
      updatedAt: now - 5000,
    },
    {
      id: 'task_demo_plain_wait',
      kind: 'work',
      threadId: 'thread_demo_main',
      title: '普通等待中任务',
      ownerCatId: 'opus55',
      status: 'doing',
      why: '等待外部通知',
      createdAt: now - 55000,
      updatedAt: now - 6000,
      pluginWait: { generation: 1, await: { kind: 'timer' } },
    },
  ];

  const ownerReads = new Map<string, any>([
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
    [
      'task_demo_sibling',
      {
        envelope: { revision: 1 },
        brief: { current: { state: 'doing' } },
        work: { title: '同线另一件事（尚无产出）', ownerCatId: 'gemini-neon', threadId: 'thread_demo_main' },
        execution: { state: 'idle', canConfirmSatisfied: true, binding: { threadId: 'thread_demo_worker', catId: 'gemini-neon' } },
      },
    ],
  ]);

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
      tasks,
      ownerReads,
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
            {
              type: 'image',
              name: '线程里别的事产出的图',
              mime: 'image/png',
              threadId: 'thread_demo_worker',
              threadTitle: '施工 C',
              catId: 'gemini-neon',
              createdAt: now - 1500,
              work: { contentRef: IMG_REF, ownerRevision: 1, currentOwnerRevision: 1, committerCatId: 'gemini-neon', versionCreatedAt: now - 1500 },
            },
          ],
        ],
      ]),
      workCovers: new Map([[`${VID_REF}:1`, { state: 'image', coverRevision: 1, image: { url: coverUrl } }]]),
      media: new Map([
        [vidPath, { type: 'video/mp4', body: FAKE_MP4 }],
        [imgPath, { type: 'image/png', body: TINY_PNG }],
        [coverUrl, { type: 'image/png', body: TINY_PNG }],
      ]),
    },
    async ({ client, deviceKey, upstream }) => {
      // 1. Rename conversation.
      const renamed = await client.patch('/v1/conversations/thread_demo_main', { title: '新对话名字' }, { authorization: `Bearer ${deviceKey}` });
      assert.equal(renamed.status, 200);
      assert.equal(renamed.json.conversation.title, '新对话名字');
      assert.ok(upstream.threadPatches.some((p) => p.threadId === 'thread_demo_main' && p.body.title === '新对话名字'));

      // 2. Task A attributes ONLY its referenced work (`VID_REF`) in `works`, separating unrelated thread work into `threadWorks`.
      const detailA = await client.get('/v1/tasks/task_demo_entrusted', { authorization: `Bearer ${deviceKey}` });
      assert.equal(detailA.status, 200);
      assert.deepEqual(detailA.json.task.works.map((w: any) => w.contentRef), [VID_REF]);
      assert.deepEqual(detailA.json.task.threadWorks.map((w: any) => w.contentRef), [IMG_REF]);
      assert.ok(detailA.json.task.steps.some((s: any) => s.title === '开始处理'));
      assert.ok(detailA.json.task.steps.some((s: any) => s.title === '聊天里的图片显示出来，点开放大'));
      assert.equal(detailA.json.task.canAccept, true);
      assert.equal(detailA.json.task.canStop, true);
      assert.equal(detailA.json.task.stopAction, 'cancel_entrusted');
      assert.equal(detailA.json.task.entrustedRevision, 3);

      // 3. Sibling Task B sharing the same thread must NOT claim Task A's output in `works`!
      const detailB = await client.get('/v1/tasks/task_demo_sibling', { authorization: `Bearer ${deviceKey}` });
      assert.equal(detailB.status, 200);
      assert.deepEqual(detailB.json.task.works, []);
      assert.equal(detailB.json.task.threadWorks.length, 2);

      // 4. Entrusted accept requires viewed `expectedRevision`: missing -> 400; stale rev 3 after host moved to 4 -> 409 revision_conflict!
      const missingRev = await client.post('/v1/tasks/task_demo_entrusted/accept', {}, { authorization: `Bearer ${deviceKey}` });
      assert.equal(missingRev.status, 400);
      assert.equal(missingRev.json.code, 'missing_expected_revision');

      // Mutate task to revision 4 behind the phone's back; phone tries to accept rev 3 -> MUST NOT silently accept rev 4!
      tasks[0].entrustedWork.revision = 4;
      ownerReads.get('task_demo_entrusted').envelope.revision = 4;
      const staleAccept = await client.post(
        '/v1/tasks/task_demo_entrusted/accept',
        { expectedRevision: 3, decisionId: DECISION_ID_1 },
        { authorization: `Bearer ${deviceKey}` },
      );
      assert.equal(staleAccept.status, 409);
      assert.equal(staleAccept.json.code, 'revision_conflict');
      assert.equal(upstream.humanTerminals[0].body.expectedRevision, 3);
      assert.equal(upstream.humanTerminals[0].body.decisionId, DECISION_ID_1);
      assert.equal(tasks[0].entrustedWork.closure.state, 'open');

      // After refreshing to rev 4, phone sends rev 4 + fresh decisionId -> accepted cleanly.
      const freshAccept = await client.post(
        '/v1/tasks/task_demo_entrusted/accept',
        { expectedRevision: 4, decisionId: DECISION_ID_2 },
        { authorization: `Bearer ${deviceKey}` },
      );
      assert.equal(freshAccept.status, 200);
      assert.equal(freshAccept.json.task.status, 'done');
      assert.equal(upstream.humanTerminals[1].body.expectedRevision, 4);
      assert.equal(upstream.humanTerminals[1].body.decisionId, DECISION_ID_2);

      // 5. Ordinary task with NO active wait reports `canStop: false` and rejects `/stop` with 409 WITHOUT marking it `done`!
      const plainDetail = await client.get('/v1/tasks/task_demo_plain_nowait', { authorization: `Bearer ${deviceKey}` });
      assert.equal(plainDetail.status, 200);
      assert.equal(plainDetail.json.task.canStop, false);
      assert.equal(plainDetail.json.task.stopAction, undefined);

      const badStop = await client.post('/v1/tasks/task_demo_plain_nowait/stop', { reason: '暂停' }, { authorization: `Bearer ${deviceKey}` });
      assert.equal(badStop.status, 409);
      assert.equal(badStop.json.code, 'task_not_stoppable');
      assert.equal(tasks[2].status, 'doing');

      // 6. Ordinary task WITH active pluginWait reports `canStop: true`, `stopAction: 'cancel_wait'`, and cancels only the wait.
      const waitDetail = await client.get('/v1/tasks/task_demo_plain_wait', { authorization: `Bearer ${deviceKey}` });
      assert.equal(waitDetail.status, 200);
      assert.equal(waitDetail.json.task.canStop, true);
      assert.equal(waitDetail.json.task.stopAction, 'cancel_wait');

      const waitStop = await client.post('/v1/tasks/task_demo_plain_wait/stop', {}, { authorization: `Bearer ${deviceKey}` });
      assert.equal(waitStop.status, 200);
      assert.equal(waitStop.json.stopOutcome.kind, 'wait_cancelled');
      assert.equal(waitStop.json.task.status, 'doing');
      assert.equal(waitStop.json.task.canStop, false);
    },
  );
});

test('PR2: running entrusted task rejects accept (409 task_running) and stop surfaces execution.stop.state=not_stopped honestly', async () => {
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
          entrustedWork: { revision: 2, intendedOutcome: '示例', artifactRefs: [], closure: { state: 'open' } },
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
      humanTerminalStop: () => ({
        state: 'not_stopped',
        reasonCode: 'terminal_binding_still_active',
        executionRefs: ['exec_active_1'],
      }),
    },
    async ({ client, deviceKey, upstream }) => {
      const early = await client.post(
        '/v1/tasks/task_demo_running/accept',
        { expectedRevision: 2, decisionId: DECISION_ID_1 },
        { authorization: `Bearer ${deviceKey}` },
      );
      assert.equal(early.status, 409);
      assert.equal(early.json.code, 'task_running');

      const stopped = await client.post(
        '/v1/tasks/task_demo_running/stop',
        { reason: '改方案了', expectedRevision: 2, decisionId: DECISION_ID_2 },
        { authorization: `Bearer ${deviceKey}` },
      );
      assert.equal(stopped.status, 200);
      assert.equal(stopped.json.stopOutcome.kind, 'entrusted_cancelled');
      assert.equal(stopped.json.stopOutcome.executionStopState, 'not_stopped');
      assert.equal(stopped.json.stopOutcome.executionStopReasonCode, 'terminal_binding_still_active');
      assert.equal(upstream.humanTerminals[1].body.decision.state, 'cancelled');
      assert.equal(upstream.humanTerminals[1].body.expectedRevision, 2);
      assert.equal(upstream.humanTerminals[1].body.decisionId, DECISION_ID_2);
    },
  );
});
