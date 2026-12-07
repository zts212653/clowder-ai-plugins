import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { HttpError } from './io.js';
import type { RouteServices } from './routes.js';

const run = promisify(execFile);

/** The phone draws avatars at 40 pt at most: 256 px covers a 3× screen with room to spare. */
export const AVATAR_SIDE = 256;
/** The largest original the gateway reads (the owner's avatars are often over 2 MB). */
const AVATAR_MAX_BYTES = 16 * 1024 * 1024;
const AVATAR_TTL_MS = 10 * 60_000;
const SIPS_TIMEOUT_MS = 15_000;

/** Turns an image into a PNG whose longer side is at most AVATAR_SIDE px; rejects when it cannot. */
export type AvatarResizer = (image: Buffer) => Promise<Buffer>;

/** The resizer on the owner's Mac: macOS `sips`, through temporary files that are always removed. */
export async function sipsThumbnail(image: Buffer): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), 'mobile-gateway-avatar-'));
  try {
    const input = join(dir, 'original');
    const output = join(dir, 'thumbnail.png');
    await writeFile(input, image);
    await run('/usr/bin/sips', ['-Z', String(AVATAR_SIDE), '-s', 'format', 'png', input, '--out', output], { timeout: SIPS_TIMEOUT_MS });
    return await readFile(output);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * `GET /v1/avatars/:catId`: the cat's avatar as a small PNG thumbnail. The original comes from the API's
 * uploads or the web's assets; the thumbnail is kept for AVATAR_TTL_MS, and a home asking for one cat
 * many times at once makes it once. When there is no image, or it cannot be read or resized, the answer
 * is 404 and the next request tries again.
 */
export function createAvatarRoute(s: RouteServices) {
  const thumbnails = new Map<string, { at: number; image: Promise<Buffer> }>();

  async function thumbnail(catId: string): Promise<Buffer> {
    const path = s.store.cats.get(catId)?.avatar;
    if (!path || !path.startsWith('/') || path.startsWith('//')) throw new Error('no avatar');
    const fromApi = path.startsWith('/api/') || path.startsWith('/uploads/');
    const session = fromApi ? await s.upstream.session().catch(() => null) : null;
    const original = await s.upstream.raw('GET', path, {
      ...(fromApi ? {} : { base: s.webBase }),
      headers: { accept: 'image/*', ...(session ? { cookie: session.cookie } : {}) },
    });
    const type = String(original.headers['content-type'] ?? '');
    if (original.status !== 200 || !type.startsWith('image/') || original.body.length > AVATAR_MAX_BYTES) throw new Error('no usable avatar');
    try {
      return await s.resizeAvatar(original.body);
    } catch (error) {
      s.log('warn', 'mobile gateway: could not make an avatar thumbnail', { catId, error: String(error) });
      throw error;
    }
  }

  return async function avatar(catId: string, res: ServerResponse): Promise<void> {
    let entry = thumbnails.get(catId);
    if (!entry || s.now() - entry.at >= AVATAR_TTL_MS) {
      const made = { at: s.now(), image: thumbnail(catId) };
      thumbnails.set(catId, made);
      made.image.catch(() => {
        if (thumbnails.get(catId) === made) thumbnails.delete(catId);
      });
      entry = made;
    }
    let body: Buffer;
    try {
      body = await entry.image;
    } catch {
      throw new HttpError(404, 'avatar_not_found', 'No avatar for this cat');
    }
    res.writeHead(200, { 'content-type': 'image/png', 'content-length': body.length, 'cache-control': 'private, max-age=3600' });
    res.end(body);
  };
}
