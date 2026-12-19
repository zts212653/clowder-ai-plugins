import type { ServerResponse } from 'node:http';
import type { RawResponse } from '../upstream/http.js';
import { HttpError } from './io.js';

export function homePathSegment(value: string): string {
  if (!value || value.length > 300 || value === '.' || value === '..' || /[\u0000-\u001f\u007f/\\]/.test(value)) {
    throw new HttpError(400, 'bad_request', 'Invalid path identifier');
  }
  return encodeURIComponent(value);
}

/** Sends the host's response status and body, including conflicts and structured unavailable states. */
export function sendHomeSource(res: ServerResponse, source: RawResponse): void {
  const type = source.headers['content-type'];
  res.writeHead(source.status, {
    'cache-control': 'no-store',
    ...(typeof type === 'string' ? { 'content-type': type } : {}),
    'content-length': source.body.length,
  });
  res.end(source.body);
}
