import { Blob } from 'node:buffer';
import type { Payload } from '../upstream/http.js';
import { HttpError } from './io.js';

export { PICTURES_ONLY_TEXT } from '../model/images.js';

/** A picture the owner sends with a message (`images` on `POST .../messages`). */
export interface SendImage {
  readonly type: 'image/jpeg' | 'image/png';
  readonly data: Buffer;
}

/** Pictures per message (the host takes 5 files). */
export const SEND_IMAGES_MAX = 4;
/** Bytes per picture: the host's own limit per file. */
export const SEND_IMAGE_MAX_BYTES = 10 * 1024 * 1024;

const KINDS = {
  'image/jpeg': { magic: Buffer.from([0xff, 0xd8, 0xff]), ext: 'jpg' },
  'image/png': { magic: Buffer.from('89504e470d0a1a0a', 'hex'), ext: 'png' },
} as const;
/** Standard base64 with its padding (what the app's `Data` encodes to). */
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const MAX_BASE64_CHARS = Math.ceil(SEND_IMAGE_MAX_BYTES / 3) * 4;

/**
 * `images` of a send body: null when left out (or null); else 1 to SEND_IMAGES_MAX pictures, each JPEG or PNG
 * bytes of that type, 1 byte to 10 MB, in base64. Anything else is 400 `bad_images`.
 */
export function sendImagesOf(value: unknown): SendImage[] | null {
  if (value === undefined || value === null) return null;
  const bad = (message: string) => new HttpError(400, 'bad_images', message);
  if (!Array.isArray(value) || value.length < 1 || value.length > SEND_IMAGES_MAX) throw bad(`images must be 1 to ${SEND_IMAGES_MAX} pictures`);
  return value.map((raw, i) => {
    const picture = raw as { type?: unknown; data?: unknown } | null;
    const type = picture?.type;
    if (type !== 'image/jpeg' && type !== 'image/png') throw bad(`images[${i}].type must be image/jpeg or image/png`);
    const text = picture!.data;
    if (typeof text !== 'string' || !text || text.length % 4 !== 0 || !BASE64.test(text)) throw bad(`images[${i}].data must be base64`);
    if (text.length > MAX_BASE64_CHARS) throw bad(`images[${i}] is larger than 10 MB`);
    const data = Buffer.from(text, 'base64');
    if (!data.length || data.length > SEND_IMAGE_MAX_BYTES) throw bad(`images[${i}] must be 1 byte to 10 MB`);
    if (!data.subarray(0, KINDS[type].magic.length).equals(KINDS[type].magic)) throw bad(`images[${i}] is not a ${type} file`);
    return { type, data };
  });
}

/**
 * A message send with pictures as the host takes it from the desktop composer (cat-cafe
 * routes/parse-multipart.ts): text fields `content`, `threadId`, `idempotencyKey`, one `confirmedTargetCats`
 * field per cat, then each picture as a file part named `images`.
 */
export async function messageForm(
  fields: { content: string; threadId: string; idempotencyKey: string; confirmedTargetCats: readonly string[] | null },
  images: readonly SendImage[],
): Promise<Payload> {
  const form = new FormData();
  form.append('content', fields.content);
  form.append('threadId', fields.threadId);
  form.append('idempotencyKey', fields.idempotencyKey);
  for (const catId of fields.confirmedTargetCats ?? []) form.append('confirmedTargetCats', catId);
  images.forEach((image, i) => form.append('images', new Blob([image.data], { type: image.type }), `photo-${i + 1}.${KINDS[image.type].ext}`));
  const encoded = new Response(form);
  return { bytes: Buffer.from(await encoded.arrayBuffer()), type: encoded.headers.get('content-type')! };
}
