import type { IncomingMessage, ServerResponse } from 'node:http';
import { MAX_BODY_BYTES } from '../constants.js';
import { UpstreamError } from '../upstream/http.js';

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** More fields for the answer body, next to `code` and `message`. */
    readonly extra?: Record<string, unknown>,
  ) {
    super(message);
  }
}

/** A non-blank string of at most `max` characters from a phone request body, else null. */
export function str(value: unknown, max = 500): string | null {
  return typeof value === 'string' && value.trim() && value.length <= max ? value : null;
}

/**
 * What the phone hears when a call to Cat Café failed: an answer it gave is `upstream_error` (a 404 is
 * `conversation_not_found` on routes about one conversation), no answer is `upstream_unavailable`.
 */
export function upstreamFailure(error: unknown, aboutConversation = true): HttpError {
  if (error instanceof UpstreamError) {
    if (error.status === 404 && aboutConversation) return new HttpError(404, 'conversation_not_found', 'No such conversation');
    return new HttpError(502, 'upstream_error', `Cat Café answered ${error.status}`);
  }
  return new HttpError(503, 'upstream_unavailable', 'Cat Café is not reachable on this Mac right now');
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': payload.length,
  });
  res.end(payload);
}

export function sendError(res: ServerResponse, status: number, code: string, message: string, extra?: Record<string, unknown>): void {
  sendJson(res, status, { code, message, ...extra });
}

export async function readJson(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) throw new HttpError(413, 'body_too_large', 'Request body is too large');
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'bad_request', 'Body is not JSON');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'bad_request', 'Body must be a JSON object');
  return value as Record<string, unknown>;
}

export function bearer(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  const match = typeof header === 'string' ? header.match(/^Bearer\s+(\S+)$/i) : null;
  return match?.[1] ?? null;
}
