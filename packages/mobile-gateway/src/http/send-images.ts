import { Blob } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import type { Payload } from '../upstream/http.js';
import { HttpError } from './io.js';

export { FILES_ONLY_TEXT, PICTURES_ONLY_TEXT } from '../model/images.js';

/** A picture the owner sends with a message (`images` on `POST .../messages`). */
export interface SendImage {
  readonly type: 'image/jpeg' | 'image/png';
  readonly data: Buffer;
}

/** A non-image file the owner sends with a message (`files` on `POST .../messages`). */
export interface SendFile {
  readonly name: string;
  readonly type: string;
  readonly data: Buffer;
}

/** A quoted message or excerpt attached to a send (`quote` on `POST .../messages`). */
export interface SendQuote {
  readonly messageId: string;
  readonly text: string;
  readonly senderCatId?: string;
}

/** Pictures per message (the host takes 5 files total across images and files). */
export const SEND_IMAGES_MAX = 4;
export const SEND_FILES_MAX = 4;
export const SEND_TOTAL_ATTACHMENTS_MAX = 5;
/** Bytes per picture/file: 10 MB per attachment on the mobile wire. */
export const SEND_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
/** Matches cat-cafe CONTEXT_ATTACHMENT_QUOTE_MAX_LENGTH. */
export const SEND_QUOTE_MAX_CHARS = 20_000;

const ALLOWED_FILE_MIMES: ReadonlySet<string> = new Set([
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'text/plain',
  'text/markdown',
  'text/csv',
  'text/html',
  'text/css',
  'text/javascript',
  'application/json',
  'application/xml',
  'application/yaml',
  'text/yaml',
  'application/zip',
  'application/x-tar',
  'application/gzip',
  'application/x-7z-compressed',
  'application/x-rar-compressed',
  'application/octet-stream',
  'audio/mpeg',
  'audio/wav',
  'audio/ogg',
  'audio/flac',
  'audio/mp4',
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/x-msvideo',
]);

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
 * `files` of a send body: null when left out (or null); else 1 to SEND_FILES_MAX files, each 1 byte to 10 MB
 * in base64 with a display filename. Unlisted MIME types fall back to `application/octet-stream` so the host accepts them.
 */
export function sendFilesOf(value: unknown): SendFile[] | null {
  if (value === undefined || value === null) return null;
  const bad = (message: string) => new HttpError(400, 'bad_files', message);
  if (!Array.isArray(value) || value.length < 1 || value.length > SEND_FILES_MAX) throw bad(`files must be 1 to ${SEND_FILES_MAX} files`);
  return value.map((raw, i) => {
    const file = raw as { name?: unknown; type?: unknown; data?: unknown } | null;
    const rawName = typeof file?.name === 'string' ? file.name.trim() : '';
    const name = rawName.replace(/[/\\]/g, '_').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 200);
    if (!name) throw bad(`files[${i}].name is required`);
    const rawType = typeof file?.type === 'string' ? file.type.trim().toLowerCase() : '';
    const type = ALLOWED_FILE_MIMES.has(rawType) ? rawType : 'application/octet-stream';
    const text = file?.data;
    if (typeof text !== 'string' || !text || text.length % 4 !== 0 || !BASE64.test(text)) throw bad(`files[${i}].data must be base64`);
    if (text.length > MAX_BASE64_CHARS) throw bad(`files[${i}] is larger than 10 MB`);
    const data = Buffer.from(text, 'base64');
    if (!data.length || data.length > SEND_IMAGE_MAX_BYTES) throw bad(`files[${i}] must be 1 byte to 10 MB`);
    return { name, type, data };
  });
}

/**
 * `quote` of a send body: null when left out (or null); else `{ messageId, text, senderCatId? }`.
 * Anything else is 400 `bad_quote`.
 */
export function sendQuoteOf(value: unknown): SendQuote | null {
  if (value === undefined || value === null) return null;
  const bad = (message: string) => new HttpError(400, 'bad_quote', message);
  if (typeof value !== 'object' || Array.isArray(value)) throw bad('quote must be an object');
  const q = value as { messageId?: unknown; text?: unknown; senderCatId?: unknown };
  const messageId = typeof q.messageId === 'string' ? q.messageId.trim() : '';
  if (!messageId || messageId.length > 200) throw bad('quote.messageId is required');
  const text = typeof q.text === 'string' ? q.text.trim() : '';
  if (!text) throw bad('quote.text is empty');
  if (text.length > SEND_QUOTE_MAX_CHARS) throw bad(`quote.text must be at most ${SEND_QUOTE_MAX_CHARS} characters`);
  let senderCatId: string | undefined;
  if (q.senderCatId !== undefined && q.senderCatId !== null) {
    if (typeof q.senderCatId !== 'string' || !q.senderCatId.trim() || q.senderCatId.trim().length > 200) {
      throw bad('quote.senderCatId must be a non-empty string');
    }
    senderCatId = q.senderCatId.trim();
  }
  return { messageId, text, ...(senderCatId ? { senderCatId } : {}) };
}

/**
 * Build the host `QuoteContextAttachment` (`v: 1`, `kind: 'quote'`, `source.kind: 'message'`).
 * Includes UTF-16 `selectionStart`/`selectionEnd` only when `quote.text` is a strict substring that
 * occurs uniquely in the source message's raw markdown; otherwise omits coordinates.
 */
export function buildQuoteContextAttachment(
  threadId: string,
  quote: SendQuote,
  rawSourceText: string | null,
): Record<string, unknown> {
  let selection: { selectionStart: number; selectionEnd: number } | undefined;
  if (rawSourceText && quote.text.length < rawSourceText.length) {
    const idx = rawSourceText.indexOf(quote.text);
    if (idx >= 0 && rawSourceText.indexOf(quote.text, idx + 1) === -1) {
      selection = { selectionStart: idx, selectionEnd: idx + quote.text.length };
    }
  }
  return {
    v: 1,
    id: `ctx-quote-${randomUUID()}`,
    kind: 'quote',
    text: quote.text,
    ...(selection ?? {}),
    source: {
      kind: 'message',
      threadId,
      messageId: quote.messageId,
      ...(quote.senderCatId ? { senderCatId: quote.senderCatId } : {}),
      selectionBasis: 'body',
    },
  };
}

/**
 * A message send with pictures and/or files as the host takes it from the desktop composer (cat-cafe
 * routes/parse-multipart.ts): text fields `content`, `threadId`, `idempotencyKey`, optional
 * `contextAttachments` (JSON string), one `confirmedTargetCats` field per cat, then each picture as an
 * `images` file part and each file as a `files` file part.
 */
export async function messageForm(
  fields: {
    content: string;
    threadId: string;
    idempotencyKey: string;
    confirmedTargetCats: readonly string[] | null;
    mentions?: readonly string[] | null;
    replyTo?: string | null;
    contextAttachments?: readonly Record<string, unknown>[] | null;
  },
  images: readonly SendImage[],
  files: readonly SendFile[] = [],
): Promise<Payload> {
  const form = new FormData();
  form.append('content', fields.content);
  form.append('threadId', fields.threadId);
  form.append('idempotencyKey', fields.idempotencyKey);
  if (fields.replyTo) {
    form.append('replyTo', fields.replyTo);
  }
  if (fields.contextAttachments?.length) {
    form.append('contextAttachments', JSON.stringify(fields.contextAttachments));
  }
  for (const catId of fields.confirmedTargetCats ?? []) form.append('confirmedTargetCats', catId);
  for (const catId of fields.mentions ?? []) form.append('mentions', catId);
  images.forEach((image, i) => form.append('images', new Blob([image.data], { type: image.type }), `photo-${i + 1}.${KINDS[image.type].ext}`));
  files.forEach((file) => form.append('files', new Blob([file.data], { type: file.type }), file.name));
  const encoded = new Response(form);
  return { bytes: Buffer.from(await encoded.arrayBuffer()), type: encoded.headers.get('content-type')! };
}
