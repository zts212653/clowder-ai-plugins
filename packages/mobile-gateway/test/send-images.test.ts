import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { ASK, bootAsk } from './ask-world.ts';
import { call, events } from './https-client.ts';

// The owner sends a screenshot or a photo from the phone: `images` on a send. The gateway hands the host a
// multipart form, as the desktop composer does. All data here is made up (the repository is public).
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('示例：一张照片')]);
const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('示例：一张截图')]);
const jpeg = (data = JPEG) => ({ type: 'image/jpeg', data: data.toString('base64') });
const png = (data = PNG) => ({ type: 'image/png', data: data.toString('base64') });
const MB = 1024 * 1024;

const filesOf = (post: any) => (post.files ?? []).map((f: any) => ({ field: f.field, filename: f.filename, type: f.type, bytes: f.data.toString('hex') }));

test('a send with pictures reaches the host as a multipart form: the words, thread, idempotency key, and each picture as an `images` file', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  const clientId = randomUUID();
  const res = await g.send({ clientId, text: '示例：看这两张', images: [jpeg(), png()] });
  assert.equal(res.status, 202);
  const post = g.upstream.posts.at(-1);
  assert.match(post.contentType, /^multipart\/form-data; boundary=/);
  assert.ok(post.csrf, 'with the CSRF token, as JSON sends');
  assert.deepEqual(post.body, { content: '示例：看这两张', threadId: ASK, idempotencyKey: clientId });
  assert.deepEqual(filesOf(post), [
    { field: 'images', filename: 'photo-1.jpg', type: 'image/jpeg', bytes: JPEG.toString('hex') },
    { field: 'images', filename: 'photo-2.png', type: 'image/png', bytes: PNG.toString('hex') },
  ]);
  const stored = g.upstream.state.messages.get(ASK)!.at(-1);
  assert.equal(res.body.messageId, stored.id);
  assert.deepEqual(stored.contentBlocks.map((b: any) => b.type), ['text', 'image', 'image']);
});

test('with expectTo the pictures go to exactly those cats: one confirmedTargetCats field per cat', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  g.upstream.state.routingPreview = () => ({ status: 200, body: { targetCats: ['codex61-sol', 'opus55'], reason: { kind: 'current_message_mentions' } } });
  const clientId = randomUUID();
  const res = await g.send({ clientId, text: '@示例宪宪 @示例小太阳 示例：看图', images: [png()], expectTo: ['opus55', 'codex61-sol'] });
  assert.equal(res.status, 202);
  assert.deepEqual(g.upstream.previews.at(-1), { scope: 'thread', threadId: ASK, content: '@示例宪宪 @示例小太阳 示例：看图' });
  assert.deepEqual(g.upstream.posts.at(-1).body, {
    content: '@示例宪宪 @示例小太阳 示例：看图',
    threadId: ASK,
    idempotencyKey: clientId,
    confirmedTargetCats: ['opus55', 'codex61-sol'],
  });
  assert.equal(g.upstream.posts.at(-1).files.length, 1);
  g.upstream.state.routingPreview = () => ({ status: 200, body: { targetCats: ['codex61-sol'], reason: { kind: 'previous_user_mentions' } } });
  const before = g.upstream.posts.length;
  const moved = await g.send({ clientId: randomUUID(), text: '示例：看图', images: [png()], expectTo: ['opus55'] });
  assert.deepEqual([moved.status, moved.body.code], [409, 'recipients_changed']);
  assert.equal(g.upstream.posts.length, before, 'nothing sent');
});

test('pictures without words: the host takes no message without words, so it gets 「[图片]」', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  for (const text of [undefined, '', '  \n']) {
    const res = await g.send({ clientId: randomUUID(), ...(text === undefined ? {} : { text }), images: [jpeg()] });
    assert.equal(res.status, 202, JSON.stringify(text));
    assert.equal(g.upstream.posts.at(-1).body.content, '[图片]');
    assert.equal(g.upstream.posts.at(-1).files.length, 1);
  }
  const empty = await g.send({ clientId: randomUUID(), text: ' ' });
  assert.deepEqual([empty.status, empty.body.code], [400, 'bad_request'], 'without pictures, words are still needed');
});

test('bad pictures are 400 bad_images and nothing is sent', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  const big = Buffer.alloc(10 * MB + 1);
  JPEG.copy(big);
  const bad: unknown[] = [
    'x',
    [],
    {},
    [jpeg(), jpeg(), jpeg(), jpeg(), jpeg()],
    [{ type: 'image/gif', data: JPEG.toString('base64') }],
    [{ type: 'image/heic', data: JPEG.toString('base64') }],
    [{ data: JPEG.toString('base64') }],
    [{ type: 'image/jpeg' }],
    [{ type: 'image/jpeg', data: '' }],
    [{ type: 'image/jpeg', data: '!!!!' }],
    [{ type: 'image/jpeg', data: `${JPEG.toString('base64')}A` }],
    [{ type: 'image/jpeg', data: JPEG.toString('base64url').replaceAll('=', '') + '-_' }],
    [{ type: 'image/jpeg', data: PNG.toString('base64') }],
    [{ type: 'image/png', data: JPEG.toString('base64') }],
    [{ type: 'image/jpeg', data: big.toString('base64') }],
    [jpeg(), null],
  ];
  for (const images of bad) {
    const res = await g.send({ clientId: randomUUID(), text: '示例：图', images });
    assert.deepEqual([res.status, res.body.code], [400, 'bad_images'], JSON.stringify(images).slice(0, 80));
  }
  assert.equal(g.upstream.posts.length, 0);
  const left = await g.send({ clientId: randomUUID(), text: '示例：没有图', images: null });
  assert.equal(left.status, 202, 'null is the same as left out');
});

test('four pictures of 10 MB each fit in one send (this route alone takes a body that large)', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  const full = Buffer.alloc(10 * MB);
  JPEG.copy(full);
  const res = await g.send({ clientId: randomUUID(), text: '示例：四张大图', images: [jpeg(full), jpeg(full), jpeg(full), jpeg(full)] });
  assert.equal(res.status, 202);
  assert.deepEqual(g.upstream.posts.at(-1).files.map((f: any) => f.data.length), [10 * MB, 10 * MB, 10 * MB, 10 * MB]);
  const other = await call(g.port, 'POST', `/v1/conversations/${ASK}/routing-preview`, { key: g.key, body: { text: 'x'.repeat(600 * 1024) } });
  assert.deepEqual([other.status, other.body.code], [413, 'body_too_large'], 'other routes keep the usual limit');
});

test('text-only sends are unchanged: JSON, no form', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  const clientId = randomUUID();
  assert.equal((await g.send({ clientId, text: '示例：只有字' })).status, 202);
  const post = g.upstream.posts.at(-1);
  assert.equal(post.contentType, 'application/json');
  assert.deepEqual(post.body, { content: '示例：只有字', threadId: ASK, idempotencyKey: clientId });
  assert.equal(post.files, undefined);
});

test('a retry that goes again sends the same pictures; the host keeps one message', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  let busy = true;
  g.upstream.state.refuseSend = () => (busy ? ((busy = false), { status: 503, body: { error: 'busy' } }) : undefined);
  const clientId = randomUUID();
  const body = { clientId, text: '示例：再发一次', images: [jpeg(), png()] };
  const first = await g.send(body);
  assert.deepEqual([first.status, first.body.code], [502, 'upstream_error']);
  const retry = await g.send({ ...body, retry: true });
  assert.equal(retry.status, 202);
  assert.equal(g.upstream.posts.length, 2);
  assert.deepEqual(filesOf(g.upstream.posts[1]), filesOf(g.upstream.posts[0]));
  assert.equal(filesOf(g.upstream.posts[1]).length, 2);
  assert.equal(g.upstream.state.messages.get(ASK)!.length, 1);
  // Answered now: a plain resend gets the same answer and sends nothing.
  assert.deepEqual((await g.send(body)).body.messageId, retry.body.messageId);
  assert.equal(g.upstream.posts.length, 2);
});

test('a send with pictures is not echoed without them: the host form comes out once, same id, pictures and all', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  const stream = events(g.port, g.key);
  t.after(stream.close);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await call(g.port, 'POST', '/v1/focus', { key: g.key, body: { conversationId: ASK } })).status, 200);
  const clientId = randomUUID();
  const res = await g.send({ clientId, text: '示例：这张截图', images: [png()] });
  assert.equal(res.status, 202);
  const id = res.body.messageId;
  const messages = () => stream.list().filter((e) => e.event === 'message' && (e.data as any).message.id === id).map((e) => (e.data as any).message);
  await stream.waitFor((e) => e.event === 'message' && (e.data as any).message.id === id && (e.data as any).message.blocks.length > 0);
  const [full] = messages();
  assert.deepEqual([full.clientId, full.text, full.author], [clientId, '示例：这张截图', { kind: 'user' }]);
  assert.equal(full.blocks.length, 1);
  assert.equal(full.blocks[0].kind, 'images');
  assert.equal(full.blocks[0].items.length, 1);
  // The picture loads through the gateway: the bytes the owner sent.
  const picture = await call(g.port, 'GET', full.blocks[0].items[0].src, { key: g.key });
  assert.deepEqual([picture.status, picture.headers['content-type']], [200, 'image/png']);
  assert.ok(Buffer.from(picture.body).equals(PNG));
  // Published once with the pictures: a later read of the conversation does not send it again.
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(messages().length, 1);
  const opened = await call(g.port, 'GET', `/v1/conversations/${ASK}`, { key: g.key });
  assert.equal(opened.body.messages.find((m: any) => m.id === id).blocks[0].kind, 'images');
});
