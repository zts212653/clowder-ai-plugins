import type { IncomingHttpHeaders, ServerResponse } from 'node:http';
import { isLastingMedia, isMediaPath } from '../model/images.js';
import { UpstreamTooLarge, type RawResponse, type UpstreamClient } from '../upstream/http.js';
import { HttpError, upstreamFailure } from './io.js';

/** The largest picture the gateway passes on. */
export const MEDIA_MAX_BYTES = 25 * 1024 * 1024;

const imageType = (headers: IncomingHttpHeaders): string | null => {
  const type = headers['content-type'];
  return typeof type === 'string' && type.toLowerCase().startsWith('image/') ? type : null;
};

/**
 * `GET /v1/media?u=<host path>`: a picture of a message (images.ts), which the phone cannot fetch from the host
 * itself. Only paths the gateway serves (`isMediaPath`, else 400 `bad_media_path`); fetched with the owner
 * session. The host's 200 with an `image/*` type is passed on as it came; 404 is `media_not_found`; a 200 that is
 * not a picture is `415 not_an_image` (its body is not read); more than MEDIA_MAX_BYTES is `502 media_too_large`;
 * any other answer `502 upstream_error`, no answer `503 upstream_unavailable`. A picture that never changes is
 * `private, max-age=86400`, the phone may keep it; a workspace file is `private, no-cache`, asked for again.
 */
export async function serveMedia(upstream: UpstreamClient, url: URL, res: ServerResponse): Promise<void> {
  const path = url.searchParams.get('u');
  if (!path || !isMediaPath(path)) throw new HttpError(400, 'bad_media_path', 'u must be the host path of a picture the gateway serves');
  let got: RawResponse;
  try {
    got = await upstream.fetchFile(path, {
      accept: 'image/*',
      maxBytes: MEDIA_MAX_BYTES,
      wantBody: (status, headers) => status === 200 && imageType(headers) !== null,
    });
  } catch (error) {
    if (error instanceof UpstreamTooLarge) throw new HttpError(502, 'media_too_large', 'The picture is larger than 25 MB');
    throw upstreamFailure(error, false);
  }
  if (got.status === 404) throw new HttpError(404, 'media_not_found', 'No such picture');
  if (got.status !== 200) throw new HttpError(502, 'upstream_error', `Cat Café answered ${got.status}`);
  const type = imageType(got.headers);
  if (!type) throw new HttpError(415, 'not_an_image', 'That file is not a picture');
  const cache = isLastingMedia(path) ? 'private, max-age=86400' : 'private, no-cache';
  res.writeHead(200, { 'content-type': type, 'content-length': got.body.length, 'cache-control': cache });
  res.end(got.body);
}
