import type { IncomingMessage, ServerResponse } from 'node:http';
import { previewRouting } from '../upstream/reads.js';
import { HttpError, readJson, sendJson, upstreamFailure } from './io.js';
import type { RouteServices } from './routes.js';

/** The host's limit for the text it previews. */
const PREVIEW_MAX_CHARS = 50_000;

/**
 * `POST /v1/conversations/:id/routing-preview` `{"text"}`: whom the host would send this text to now, by
 * the text alone (protocol v1, "Whom a message goes to"); the composer shows it. Read-only. `reason` is the
 * host's; for its thread policy, the base reason it gives (else `thread_policy`).
 */
export function createRoutingPreviewRoute(s: RouteServices, requireConversation: (id: string) => Promise<void>) {
  const cats = (ids: readonly string[]) => ids.map((catId) => ({ catId, name: s.store.catNames(catId).name }));

  return async function routingPreview(threadId: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson(req);
    if (typeof body.text !== 'string' || body.text.length > PREVIEW_MAX_CHARS)
      throw new HttpError(400, 'bad_request', `text must be a string of at most ${PREVIEW_MAX_CHARS} characters`);
    await requireConversation(threadId);
    let preview;
    try {
      preview = await previewRouting(s.upstream, threadId, body.text);
    } catch (error) {
      throw upstreamFailure(error);
    }
    const { kind, baseKind } = preview.reason;
    sendJson(res, 200, {
      targets: cats(preview.targetCats),
      reason: kind === 'thread_policy' ? (baseKind ?? kind) : kind,
      unavailable: cats(preview.unavailableTargets),
      requiresConfirmation: preview.requiresConfirmation,
    });
  };
}
