import { randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

/** A file part of a multipart form, as the host's parser hands it over. */
export interface FormFile {
  readonly field: string;
  readonly filename: string;
  readonly type: string;
  readonly data: Buffer;
}

/** A file the fake host serves: by request path and query. */
export interface FakeFile {
  readonly status?: number;
  readonly type: string;
  readonly body: Buffer;
  /** Sent without a content-length (chunked), so only the bytes say how large it is. */
  readonly noLength?: boolean;
  /** The host's Cache-Control, when it sends one (cat-cafe sends `private, no-store` for work media). */
  readonly cache?: string;
}

/**
 * A `multipart/form-data` message send as the host reads it (cat-cafe routes/parse-multipart.ts): text fields,
 * a repeated name collecting into a list, and every file part.
 */
export async function readForm(req: IncomingMessage): Promise<{ fields: Record<string, string | string[]>; files: FormFile[] }> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const form = await new Request('http://fake/', {
    method: 'POST',
    headers: { 'content-type': String(req.headers['content-type'] ?? '') },
    body: Buffer.concat(chunks),
  }).formData();
  const fields: Record<string, string | string[]> = {};
  const files: FormFile[] = [];
  for (const [name, value] of form) {
    if (typeof value === 'string') {
      const existing = fields[name];
      fields[name] = existing === undefined ? value : Array.isArray(existing) ? [...existing, value] : [existing, value];
    } else files.push({ field: name, filename: value.name, type: value.type, data: Buffer.from(await value.arrayBuffer()) });
  }
  return { fields, files };
}

/** The fields as the host's schema reads them: `confirmedTargetCats` always a list. */
export function formBody(fields: Record<string, string | string[]>): Record<string, unknown> {
  const { confirmedTargetCats, ...rest } = fields;
  return { ...rest, ...(confirmedTargetCats === undefined ? {} : { confirmedTargetCats: [confirmedTargetCats].flat() }) };
}

/**
 * As the host stores a multipart send: each image file under `/uploads/<time>-<random>.<ext>` (then served),
 * and the message's content blocks: its text, then one image block per picture.
 */
export function storeUploads(media: Map<string, FakeFile>, content: string, files: readonly FormFile[]): unknown[] {
  const pictures = files.filter((f) => f.type.startsWith('image/'));
  const urls = pictures.map((f) => {
    const url = `/uploads/${Date.now()}-${randomBytes(4).toString('hex')}.${f.type === 'image/png' ? 'png' : 'jpg'}`;
    media.set(url, { type: f.type, body: f.data });
    return url;
  });
  return [...(content ? [{ type: 'text', text: content }] : []), ...urls.map((url) => ({ type: 'image', url }))];
}
