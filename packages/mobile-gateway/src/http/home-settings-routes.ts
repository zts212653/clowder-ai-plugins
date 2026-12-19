import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DeviceRecord } from '../pairing/devices.js';
import type { HomeRouteGuards } from './home-routes.js';
import { homePathSegment, sendHomeSource } from './home-source.js';
import { HttpError, readJson } from './io.js';
import type { RouteServices } from './routes.js';

const PORTRAIT_REF = /^asset:sha256:[a-f0-9]{64}$/;
const CAT_ID = /^[a-zA-Z0-9_-]{1,100}$/;
const MAX_PORTRAIT_BYTES = 16 * 1024 * 1024;

export function createHomeSettingsRoutes(s: RouteServices, guards: HomeRouteGuards) {
  async function write(
    method: 'PATCH' | 'PUT',
    path: string,
    body: Record<string, unknown>,
    threadId: string,
    device: DeviceRecord,
    res: ServerResponse,
  ): Promise<void> {
    await guards.requireConversation(threadId);
    guards.requireNotRevoked(device);
    const source = await s.upstream.forward(method, path, { body, headers: { origin: new URL(s.webBase).origin } });
    if (source.status >= 200 && source.status < 300) s.sync.homeData.settingsChanged();
    sendHomeSource(res, source);
  }

  async function membership(threadId: string, device: DeviceRecord, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = `/api/threads/${homePathSegment(threadId)}`;
    const body = await readJson(req, 4096);
    const { homeName, homeExcluded } = body;
    const validName = homeName === null || (typeof homeName === 'string' && homeName.trim().length <= 200);
    if (Object.keys(body).length !== 1 || (!validName && typeof homeExcluded !== 'boolean')) {
      throw new HttpError(400, 'bad_request', 'Send one Home setting: homeName or homeExcluded');
    }
    await write('PATCH', path, body, threadId, device, res);
  }

  async function face(threadId: string, device: DeviceRecord, req: IncomingMessage, res: ServerResponse): Promise<void> {
    homePathSegment(threadId);
    const body = await readJson(req, 4096);
    const { primaryCatId, primaryAvatarRef } = body;
    if (
      Object.keys(body).some((key) => key !== 'primaryCatId' && key !== 'primaryAvatarRef') ||
      (primaryCatId !== null && !(typeof primaryCatId === 'string' && CAT_ID.test(primaryCatId))) ||
      (primaryAvatarRef !== undefined &&
        (primaryCatId === null || typeof primaryAvatarRef !== 'string' || !PORTRAIT_REF.test(primaryAvatarRef)))
    ) {
      throw new HttpError(400, 'bad_request', 'Invalid Home cat or portrait');
    }
    await write('PUT', '/api/config/thread-attention', { threadId, ...body }, threadId, device, res);
  }

  async function portraits(catId: string, url: URL, res: ServerResponse): Promise<void> {
    if (!CAT_ID.test(catId)) throw new HttpError(400, 'bad_request', 'Invalid cat');
    const keys = [...url.searchParams.keys()];
    const after = url.searchParams.get('after');
    if (keys.length && (keys.length !== 1 || keys[0] !== 'after' || !after || !/^\d{1,9}$/.test(after))) {
      throw new HttpError(400, 'bad_request', 'Invalid portrait page');
    }
    const query = new URLSearchParams({ view: 'sidebar' });
    if (after !== null) query.set('after', after);
    sendHomeSource(res, await s.upstream.forward('GET', `/api/cats/${catId}/canon-avatar?${query}`));
  }

  async function portraitImage(catId: string, url: URL, res: ServerResponse): Promise<void> {
    const ref = url.searchParams.get('ref');
    if (!CAT_ID.test(catId) || !ref || !PORTRAIT_REF.test(ref) || [...url.searchParams.keys()].length !== 1) {
      throw new HttpError(400, 'bad_request', 'Invalid portrait');
    }
    const source = await s.upstream.fetchFile(
      `/api/cats/${catId}/avatar?portrait=${encodeURIComponent(ref)}`,
      { accept: 'image/*', maxBytes: MAX_PORTRAIT_BYTES },
    );
    if (source.status === 200 && !String(source.headers['content-type']).startsWith('image/')) {
      throw new HttpError(502, 'upstream_error', 'The host did not return a portrait');
    }
    sendHomeSource(res, source);
  }

  return { membership, face, portraits, portraitImage };
}
