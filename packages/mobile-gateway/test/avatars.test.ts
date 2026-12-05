// Cat avatars reach the phone as small thumbnails (protocol v1, `GET /v1/avatars/:catId`): the owner's
// avatars are often over 2 MB, the phone draws them at 40 pt. All data is made up.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { createMobileGatewayPlugin } from '../src/index.ts';
import { sipsThumbnail } from '../src/http/avatars.ts';
import { DeviceRegistry } from '../src/pairing/devices.ts';
import { startFakeUpstream } from './fake-upstream.ts';
import { memoryStorage, silentLog } from './helpers.ts';
import { call } from './https-client.ts';

const MIB = 1024 * 1024;
const TTL = 10 * 60_000;

async function boot(resizeAvatar: (image: Buffer) => Promise<Buffer>) {
  const big = Buffer.alloc(3 * MIB, 1); // a 3 MB avatar, as many real ones are
  const huge = Buffer.alloc(17 * MIB, 2); // over the 16 MiB input cap
  const broken = Buffer.from('示例：不是图片');
  const upstream = await startFakeUpstream({
    cats: [
      { id: 'cat-big', nickname: '示例大头像', avatar: '/avatars/big.png' },
      { id: 'cat-huge', nickname: '示例超大', avatar: '/avatars/huge.png' },
      { id: 'cat-broken', nickname: '示例坏图', avatar: '/avatars/broken.png' },
      { id: 'cat-none', nickname: '示例没头像' },
    ],
    threads: [],
    messages: new Map(),
    executions: [],
    groups: [],
    avatars: new Map([
      ['/avatars/big.png', big],
      ['/avatars/huge.png', huge],
      ['/avatars/broken.png', broken],
    ]),
    cancel: () => ({ status: 200, body: {} }),
  });
  let clock = Date.now();
  const dataPath = await mkdtemp(join(tmpdir(), 'mg-avatar-'));
  const storage = memoryStorage();
  const host = { dataPath, storage, config: { get: async () => undefined }, log: silentLog };
  const definition = createMobileGatewayPlugin({ upstreamBase: upstream.url, webBase: upstream.url, bindHost: '127.0.0.1', listenPort: 0, now: () => clock, resizeAvatar }).create();
  const settings = definition.settings(host);
  const activation = await definition.start(host);
  const rows = (await settings.actions['mobile.devices']!({})) as any;
  const port = Number(/:(\d+)$|端口 (\d+)/.exec(rows.data.rows[0].detail)!.slice(1).find(Boolean));
  const { code } = await new DeviceRegistry(storage).createPairCode();
  const key = (await call(port, 'POST', '/v1/pair', { body: { code, deviceName: '示例 iPhone', platform: 'ios' } })).body.deviceKey as string;
  assert.ok(key);
  return {
    big,
    get: (catId: string) => call(port, 'GET', `/v1/avatars/${catId}`, { key }),
    advance: (ms: number) => void (clock += ms),
    async close() {
      await activation.stop();
      await upstream.close();
      await rm(dataPath, { recursive: true, force: true });
    },
  };
}

test('an avatar is served as the thumbnail the resizer made, once per cat within the cache time', async (t) => {
  const calls: number[] = [];
  const g = await boot(async (image) => {
    calls.push(image.length);
    if (image.toString('utf8').startsWith('示例')) throw new Error('not an image');
    return Buffer.from(`thumb-${calls.length}`);
  });
  t.after(g.close);

  const [first, second] = await Promise.all([g.get('cat-big'), g.get('cat-big')]); // a home asks for one cat many times at once
  for (const res of [first, second]) assert.deepEqual([res.status, res.headers['content-type'], String(res.body)], [200, 'image/png', 'thumb-1']);
  assert.equal((await g.get('cat-big')).status, 200);
  assert.deepEqual(calls, [g.big.length]); // the 3 MB original went in once

  const broken = await g.get('cat-broken');
  assert.deepEqual([broken.status, broken.body.code], [404, 'avatar_not_found']); // the resizer failed: no original as a fallback
  const huge = await g.get('cat-huge');
  assert.deepEqual([huge.status, huge.body.code], [404, 'avatar_not_found']); // over 16 MiB: not even read into the resizer
  assert.equal((await g.get('cat-none')).status, 404);
  assert.equal(calls.length, 2);

  g.advance(TTL + 1);
  assert.equal(String((await g.get('cat-big')).body), 'thumb-3'); // the cache time is over: made again
});

/** A plain RGB PNG of the given size (real bytes, so sips can read it). */
function png(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.alloc((width * 3 + 1) * height, 0x80);
  for (let y = 0; y < height; y++) rows[y * (width * 3 + 1)] = 0;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

test('on the Mac, sips makes a PNG whose longer side is at most 256 px', { skip: process.platform !== 'darwin' && 'sips is macOS only' }, async () => {
  const thumb = await sipsThumbnail(png(1200, 600));
  assert.equal(thumb.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.deepEqual([thumb.readUInt32BE(16), thumb.readUInt32BE(20)], [256, 128]);
  await assert.rejects(sipsThumbnail(Buffer.from('示例：不是图片')));
});
