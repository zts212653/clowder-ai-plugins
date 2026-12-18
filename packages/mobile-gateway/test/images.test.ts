import assert from 'node:assert/strict';
import test from 'node:test';
import { blocksOf, mapBlock } from '../src/model/blocks.ts';
import { isMediaPath, mediaSrc } from '../src/model/images.ts';
import { mapMessage, type UpstreamMessage } from '../src/model/messages.ts';

// Pictures in messages: a cat's gallery, a work card, and pictures attached to a message. The phone gets
// each one through the gateway (`/v1/media?u=<host path>`). All data here is made up (the repository is public).
const MAIN = 'thread_demo_main';
const cats = () => ({ name: '示例布偶', model: null });
const WORK_REF = `work:${'ab12'.repeat(16)}`;
const WORK_PATH = `/api/content-publications/work%3A${'ab12'.repeat(16)}/media/3`;

const cat = (over: Partial<UpstreamMessage> = {}): UpstreamMessage => ({
  id: 'msg_demo_0301',
  type: 'assistant',
  from: { kind: 'agent', catId: 'opus55' },
  catId: 'opus55',
  content: '示例：做好了，看图。',
  timestamp: 1795959900000,
  ...over,
});

const owner = (over: Partial<UpstreamMessage> = {}): UpstreamMessage => ({
  id: 'msg_demo_0302',
  type: 'user',
  from: { kind: 'user', userId: 'default-user' },
  catId: null,
  content: '示例：这张截图你看下',
  timestamp: 1795959800000,
  ...over,
});

test('servable host paths: uploads by plain file name, workspace raw files with a query, published work media and work cover', () => {
  for (const ok of [
    '/uploads/1795959800000-demo1234.png',
    '/uploads/a.b_c-d.JPG',
    '/api/workspace/file/raw?worktreeId=demo&path=docs%2Fdemo.png',
    '/api/workspace/file/raw?path=示例/图.png',
    WORK_PATH,
    `/api/works/cover/image?contentRef=${encodeURIComponent(WORK_REF)}&ownerRevision=3&coverRevision=1`,
  ])
    assert.equal(isMediaPath(ok), true, ok);
  for (const bad of [
    '/uploads/../x',
    '/uploads/..',
    '/uploads/.',
    '/uploads/a/b',
    '/uploads/',
    '/uploads/a%2Fb.png',
    '/uploads/a b.png',
    '/uploads/a.png?x=1',
    '/Uploads/a.png',
    'uploads/a.png',
    '//uploads/a.png',
    'https://example.invalid/uploads/a.png',
    '/api/workspace/file/raw',
    '/api/workspace/file/raw?',
    '/api/workspace/file/raw/../../x?y=1',
    '/api/workspace/file/rawx?y=1',
    '/api/workspace/file/raw?a=1\nb',
    '/api/workspace/file/raw?a=1#frag',
    '/api/threads?x=1',
    '/avatars/opus.png',
    `/api/content-publications/${WORK_REF}/media/3`,
    `/api/content-publications/work%3A${'AB12'.repeat(16)}/media/3`,
    `/api/content-publications/work%3A${'ab12'.repeat(15)}/media/3`,
    `/api/content-publications/work%3A${'ab12'.repeat(16)}/media/0`,
    `/api/content-publications/work%3A${'ab12'.repeat(16)}/media/3?x=1`,
    `/api/content-publications/work%3A${'ab12'.repeat(16)}`,
    '',
  ])
    assert.equal(isMediaPath(bad), false, bad);
  assert.equal(mediaSrc('/uploads/a.png'), '/v1/media?u=%2Fuploads%2Fa.png');
});

test('a gallery keeps the items it can serve, with alt and caption; title only when given', () => {
  const block = mapBlock({
    kind: 'media_gallery',
    v: 1,
    id: 'g1',
    title: '示例：三张图',
    items: [
      { url: '/uploads/demo-1.png', alt: '示例：第一张', caption: '示例：说明' },
      { url: 'https://example.invalid/demo-2.png', alt: '外链' },
      { url: '/api/workspace/file/raw?worktreeId=demo&path=out%2Fdemo-3.jpg', alt: '' },
      { url: 42 },
      null,
    ],
  });
  assert.deepEqual(block, {
    kind: 'images',
    title: '示例：三张图',
    items: [
      { src: '/v1/media?u=%2Fuploads%2Fdemo-1.png', alt: '示例：第一张', caption: '示例：说明' },
      { src: `/v1/media?u=${encodeURIComponent('/api/workspace/file/raw?worktreeId=demo&path=out%2Fdemo-3.jpg')}` },
    ],
  });
  assert.deepEqual(mapBlock({ kind: 'media_gallery', items: [{ url: '/uploads/demo.png' }] }), { kind: 'images', items: [{ src: '/v1/media?u=%2Fuploads%2Fdemo.png' }] });
  assert.deepEqual(mapBlock({ kind: 'media_gallery', title: '  ', items: [{ url: '/uploads/demo.png' }] }), { kind: 'images', items: [{ src: '/v1/media?u=%2Fuploads%2Fdemo.png' }] });
});

test('a gallery with nothing it can serve stays the one-line placeholder', () => {
  assert.deepEqual(mapBlock({ kind: 'media_gallery', title: '示例：外链图', items: [{ url: 'https://example.invalid/a.png' }, { url: '/uploads/../a.png' }] }), {
    kind: 'unsupported',
    title: '示例：外链图',
  });
  assert.deepEqual(mapBlock({ kind: 'media_gallery', items: [] }), { kind: 'unsupported', title: '图片' });
  assert.deepEqual(mapBlock({ kind: 'media_gallery' }), { kind: 'unsupported', title: '图片' });
});

test('a work card maps HTML, image and video work_reference cards to tappable work blocks; invalid refs stay cards', () => {
  const work = (meta: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
    kind: 'card',
    v: 1,
    id: 'work-reference-demo',
    title: '示例：海报',
    bodyMarkdown: '示例：第三版',
    meta: { kind: 'work_reference', reference: { contentRef: WORK_REF, ownerRevision: 3 }, ...meta },
    ...over,
  });
  assert.deepEqual(mapBlock(work({})), {
    kind: 'work',
    contentRef: WORK_REF,
    ownerRevision: 3,
    title: '示例：海报',
    mediaKind: 'image',
    coverSrc: `/v1/media?u=${encodeURIComponent(WORK_PATH)}`,
  });
  assert.deepEqual(mapBlock(work({ mediaType: 'text/html' })), {
    kind: 'work',
    contentRef: WORK_REF,
    ownerRevision: 3,
    title: '示例：海报',
    mediaKind: 'html',
    mime: 'text/html',
  });
  assert.deepEqual(mapBlock(work({ mediaType: 'video/mp4', coverUrl: `/api/works/cover/image?contentRef=${encodeURIComponent(WORK_REF)}&ownerRevision=3&coverRevision=1` })), {
    kind: 'work',
    contentRef: WORK_REF,
    ownerRevision: 3,
    title: '示例：海报',
    mediaKind: 'video',
    mime: 'video/mp4',
    coverSrc: `/v1/media?u=${encodeURIComponent(`/api/works/cover/image?contentRef=${encodeURIComponent(WORK_REF)}&ownerRevision=3&coverRevision=1`)}`,
  });
  const card = { kind: 'card', title: '示例：海报', body: '示例：第三版' };
  assert.deepEqual(mapBlock(work({ reference: { contentRef: 'video-project:demo', ownerRevision: 3 } })), card);
  assert.deepEqual(mapBlock(work({ reference: { contentRef: WORK_REF, ownerRevision: 0 } })), card);
  assert.deepEqual(mapBlock(work({ reference: { contentRef: WORK_REF, ownerRevision: 1.5 } })), card);
  assert.deepEqual(mapBlock(work({ reference: null })), card);
  assert.deepEqual(mapBlock(work({ kind: 'something_else' })), card);
});

test('pictures attached to a message become one images block before its other blocks', () => {
  const m = mapMessage(
    cat({
      contentBlocks: [
        { type: 'text', text: '示例：做好了，看图。' },
        { type: 'image', url: '/uploads/demo-a.png', alt: '示例：图一' },
        { type: 'image', url: 'https://example.invalid/demo-b.png' },
        { type: 'image', url: '/uploads/demo-c.jpg' },
        { type: 'file', url: '/uploads/demo.pdf', fileName: 'demo.pdf', mimeType: 'application/pdf' },
      ],
      extra: { rich: { v: 1, blocks: [{ kind: 'card', title: '示例：卡片' }] } },
    }),
    MAIN,
    cats,
  );
  assert.deepEqual(m?.blocks, [
    { kind: 'images', items: [{ src: '/v1/media?u=%2Fuploads%2Fdemo-a.png', alt: '示例：图一' }, { src: '/v1/media?u=%2Fuploads%2Fdemo-c.jpg' }] },
    { kind: 'files', items: [{ name: 'demo.pdf', mimeType: 'application/pdf' }] },
    { kind: 'card', title: '示例：卡片', body: '' },
  ]);
  const unservable = mapMessage(cat({ contentBlocks: [{ type: 'image', url: 'data:image/png;base64,AAAA' }] }), MAIN, cats);
  assert.deepEqual(unservable?.blocks, []);
  assert.deepEqual(blocksOf(undefined), []);
});

test('a message of pictures only (no words) is kept; the owner\'s too', () => {
  const pictures = [{ type: 'image', url: '/uploads/demo-shot.png' }];
  const fromOwner = mapMessage(owner({ content: '', contentBlocks: pictures }), MAIN, cats);
  assert.equal(fromOwner?.text, '');
  assert.deepEqual(fromOwner?.blocks, [{ kind: 'images', items: [{ src: '/v1/media?u=%2Fuploads%2Fdemo-shot.png' }] }]);
  assert.ok(mapMessage(cat({ content: '', contentBlocks: pictures }), MAIN, cats));
  assert.equal(mapMessage(owner({ content: '', contentBlocks: [{ type: 'image', url: 'https://example.invalid/x.png' }] }), MAIN, cats), null);
});

test('an owner send with pictures is not echoed: its host form comes out once when read, and is not counted twice', async () => {
  const { GatewayStore } = await import('../src/state/store.ts');
  const T = 'thread_demo_pictures';
  const hostForm = (id: string): UpstreamMessage =>
    owner({ id, content: '示例：截图', timestamp: 1795959800000, clientMessageId: 'c0ffee00-0000-4000-8000-000000000001', contentBlocks: [{ type: 'image', url: '/uploads/demo.png' }] });
  const store = new GatewayStore(() => 1795959900000);
  store.noteOwnerSent(T, 'msg_demo_a', 1795959800000, true);
  store.noteOwnerSent(T, 'msg_demo_a', 1795959800000, true); // a retry answered before the host form was read
  const first = store.ingest(T, [hostForm('msg_demo_a')]);
  assert.deepEqual(first.map((m) => [m.id, m.blocks[0]?.kind]), [['msg_demo_a', 'images']]);
  assert.deepEqual(store.ingest(T, [hostForm('msg_demo_a')]), [], 'once');
  store.noteOwnerSent(T, 'msg_demo_a', 1795959800000, true);
  assert.deepEqual(store.ingest(T, [hostForm('msg_demo_a')]), [], 'a retry answered after it is out publishes nothing more');

  // The host form read before the gateway had its answer: nothing more to publish.
  assert.equal(store.ingest(T, [hostForm('msg_demo_b')]).length, 1);
  store.noteOwnerSent(T, 'msg_demo_b', 1795959800000, true);
  assert.deepEqual(store.ingest(T, [hostForm('msg_demo_b')]), []);

  // Words only: echoed as before, so the host form is never published again.
  store.noteOwnerSent(T, 'msg_demo_c', 1795959800000);
  assert.deepEqual(store.ingest(T, [hostForm('msg_demo_c')]), []);
  assert.equal(store.ownerLastAt(T), 1795959800000);
  assert.equal(store.quietInput().ownerActivity.get(T)?.count, 3, 'three owner messages, each counted once');
});

test('「[图片]」, sent for pictures alone, is not shown on the phone; anywhere else it is words like any other', () => {
  const pictures = [{ type: 'image', url: '/uploads/demo.png' }];
  const alone = mapMessage(owner({ content: '[图片]', contentBlocks: pictures }), MAIN, cats)!;
  assert.equal(alone.text, '');
  assert.equal(alone.blocks[0]?.kind, 'images');
  assert.equal(mapMessage(owner({ content: '[图片] 这张', contentBlocks: pictures }), MAIN, cats)!.text, '[图片] 这张');
  assert.equal(mapMessage(owner({ content: '[图片]' }), MAIN, cats)!.text, '[图片]', 'no pictures: his own words');
});
