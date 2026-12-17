import assert from 'node:assert/strict';
import test from 'node:test';
import { bootAsk } from './ask-world.ts';
import { call } from './https-client.ts';

// `GET /v1/media?u=<host path>`: the phone cannot reach the host, so the gateway fetches a picture with the
// owner session and passes it on. All data here is made up (the repository is public).
const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('示例：一张小图')]);
const WORK = `/api/content-publications/work%3A${'cd34'.repeat(16)}/media/2`;
const MB = 1024 * 1024;
const media = (path: string) => `/v1/media?u=${encodeURIComponent(path)}`;

test('pictures need a paired device key: the phone\'s and the watch\'s both work', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  g.upstream.state.media = new Map([['/uploads/demo-1.png', { type: 'image/png', body: PNG }]]);
  assert.deepEqual([(await call(g.port, 'GET', media('/uploads/demo-1.png'))).status], [401]);
  const wrong = await call(g.port, 'GET', media('/uploads/demo-1.png'), { key: 'mgk_demo_not_a_key' });
  assert.deepEqual([wrong.status, wrong.body.code], [401, 'device_unknown']);
  assert.deepEqual(g.upstream.mediaReads, [], 'nothing reached the host');
  const watch = await call(g.port, 'POST', '/v1/devices/watch', { key: g.key, body: { deviceName: '示例 Apple Watch' } });
  assert.equal(watch.status, 200);
  const fromWatch = await call(g.port, 'GET', media('/uploads/demo-1.png'), { key: watch.body.deviceKey });
  assert.equal(fromWatch.status, 200);
  assert.ok(Buffer.from(fromWatch.body).equals(PNG));
});

test('a picture comes as the host gave it: its type and length; an upload is kept for a day, a workspace file is checked again, and the host\'s no-store (a work: it can be withdrawn) is passed on', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
  const raw = '/api/workspace/file/raw?worktreeId=demo&path=out%2F%E7%A4%BA%E4%BE%8B.jpg';
  const WORK_PLAIN = `/api/content-publications/work%3A${'ef56'.repeat(16)}/media/1`;
  g.upstream.state.media = new Map([
    ['/uploads/demo-1.png', { type: 'image/png', body: PNG, cache: 'public, max-age=0' }],
    ['/uploads/demo-2.png', { type: 'image/png', body: PNG, cache: 'private, no-store' }],
    [raw, { type: 'image/jpeg', body: JPEG, noLength: true }],
    [WORK, { type: 'image/webp', body: PNG, cache: 'private, no-store' }],
    [WORK_PLAIN, { type: 'image/webp', body: PNG }],
  ]);
  const day = 'private, max-age=86400';
  const cases = [
    ['/uploads/demo-1.png', 'image/png', PNG, day],
    ['/uploads/demo-2.png', 'image/png', PNG, 'private, no-store'],
    [raw, 'image/jpeg', JPEG, 'private, no-cache'],
    [WORK, 'image/webp', PNG, 'private, no-store'],
    [WORK_PLAIN, 'image/webp', PNG, 'private, no-cache'],
  ] as const;
  for (const [path, type, body, cache] of cases) {
    const res = await call(g.port, 'GET', media(path), { key: g.key });
    assert.equal(res.status, 200, path);
    assert.deepEqual([res.headers['content-type'], res.headers['content-length'], res.headers['cache-control']], [type, String(body.length), cache], path);
    assert.ok(Buffer.from(res.body).equals(body), path);
  }
  assert.deepEqual(g.upstream.mediaReads, cases.map(([path]) => path), 'asked of the host exactly as named, with the owner session');
});

test('a work withdrawn after it was shown: the host\'s 403 (or 410) is 404 media_not_found, so the phone lets the picture go', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  g.upstream.state.media = new Map([[WORK, { type: 'image/webp', body: PNG, cache: 'private, no-store' }]]);
  assert.equal((await call(g.port, 'GET', media(WORK), { key: g.key })).status, 200);
  for (const status of [403, 410]) {
    g.upstream.state.media = new Map([[WORK, { status, type: 'application/json', body: Buffer.from('{"error":"withdrawn"}') }]]);
    const res = await call(g.port, 'GET', media(WORK), { key: g.key });
    assert.deepEqual([res.status, res.body.code], [404, 'media_not_found'], String(status));
  }
});

test('only the host paths the gateway serves: anything else is 400 bad_media_path and never reaches the host', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  for (const bad of ['/uploads/../x', '/uploads/a/b', '/uploads/..', '/uploads/', '/api/threads', '/api/workspace/file/raw', '/avatars/opus.png', 'https://example.invalid/a.png', `/api/content-publications/work:${'cd34'.repeat(16)}/media/2`]) {
    const res = await call(g.port, 'GET', media(bad), { key: g.key });
    assert.deepEqual([res.status, res.body.code], [400, 'bad_media_path'], bad);
  }
  for (const path of ['/v1/media', '/v1/media?u=', '/v1/media?x=%2Fuploads%2Fa.png']) {
    const res = await call(g.port, 'GET', path, { key: g.key });
    assert.deepEqual([res.status, res.body.code], [400, 'bad_media_path'], path);
  }
  assert.deepEqual(g.upstream.mediaReads, []);
});

test('missing is 404 media_not_found; not a picture is 415 not_an_image (a video is not read on); over 25 MB is 502 media_too_large; other answers 502', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  g.upstream.state.media = new Map([
    ['/uploads/page.html', { type: 'text/html; charset=utf-8', body: Buffer.from('<p>示例</p>') }],
    [WORK, { type: 'video/mp4', body: Buffer.alloc(30 * MB) }],
    ['/uploads/huge.png', { type: 'image/png', body: Buffer.alloc(25 * MB + 1) }],
    ['/uploads/huge-chunked.png', { type: 'image/png', body: Buffer.alloc(25 * MB + 1), noLength: true }],
    ['/uploads/just-25.png', { type: 'image/png', body: Buffer.alloc(25 * MB) }],
    ['/uploads/broken.png', { status: 500, type: 'application/json', body: Buffer.from('{}') }],
  ]);
  const expect = async (path: string, status: number, code?: string) => {
    const res = await call(g.port, 'GET', media(path), { key: g.key });
    assert.deepEqual([res.status, code ? res.body.code : undefined], [status, code], path);
    return res;
  };
  await expect('/uploads/missing.png', 404, 'media_not_found');
  await expect('/uploads/page.html', 415, 'not_an_image');
  await expect(WORK, 415, 'not_an_image');
  await expect('/uploads/huge.png', 502, 'media_too_large');
  await expect('/uploads/huge-chunked.png', 502, 'media_too_large');
  assert.equal(Number((await expect('/uploads/just-25.png', 200)).headers['content-length']), 25 * MB);
  await expect('/uploads/broken.png', 502, 'upstream_error');
});

test('a host that forgot the session (it restarted): the gateway takes a new one and the picture still comes', async (t) => {
  const g = await bootAsk();
  t.after(g.close);
  g.upstream.state.media = new Map([['/uploads/demo-1.png', { type: 'image/png', body: PNG }]]);
  assert.equal((await call(g.port, 'GET', media('/uploads/demo-1.png'), { key: g.key })).status, 200);
  g.upstream.restart();
  const again = await call(g.port, 'GET', media('/uploads/demo-1.png'), { key: g.key });
  assert.equal(again.status, 200);
  assert.ok(Buffer.from(again.body).equals(PNG));
});
