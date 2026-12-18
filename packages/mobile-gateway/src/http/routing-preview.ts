import type { IncomingMessage, ServerResponse } from 'node:http';
import { previewNewThreadRouting, previewRouting, type RoutingPreview } from '../upstream/reads.js';
import { HttpError, readJson, sendJson, upstreamFailure } from './io.js';
import type { RouteServices } from './routes.js';

/** The host's limit for the text it previews. */
const PREVIEW_MAX_CHARS = 50_000;
/** Host `createThreadSchema` / `routingPreviewBodySchema` limit for preferredCats. */
const PREFERRED_CATS_MAX = 10;

/** Default preferred cats for a prospective new thread: the 「总」 conversation's leading cat when known. */
export function defaultNewConversationPreferredCats(s: RouteServices): string[] {
  const generalId = s.store.generalThreadId();
  if (!generalId) return [];
  const catId = s.sync.presenter().conversation(generalId).cat?.id;
  if (!catId || !s.store.cats.has(catId)) return [];
  return [catId];
}

/** Parses optional `preferredCats` (`0..10` distinct non-blank cat ids) for new-thread endpoints. */
export function optionalPreferredCats(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length > PREFERRED_CATS_MAX) {
    throw new HttpError(400, 'bad_request', `preferredCats must be an array of at most ${PREFERRED_CATS_MAX} cat ids`);
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    if (typeof raw !== 'string') throw new HttpError(400, 'bad_request', 'preferredCats entries must be non-empty strings');
    const id = raw.trim();
    if (!id || id.length > 200 || seen.has(id)) {
      throw new HttpError(400, 'bad_request', 'preferredCats must contain distinct non-empty cat ids');
    }
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * `POST /v1/conversations/:id/routing-preview` `{"text"}` and
 * `POST /v1/conversations/routing-preview` `{"text", "preferredCats"?}`:
 * whom the host would send this text to now, by the text alone (protocol v1, "Whom a message goes to").
 */
export function createRoutingPreviewRoute(s: RouteServices, requireConversation: (id: string) => Promise<void>) {
  const cats = (ids: readonly string[]) => ids.map((catId) => ({ catId, name: s.store.catNames(catId).name }));
  const present = (preview: RoutingPreview) => {
    const { kind, baseKind } = preview.reason;
    return {
      targets: cats(preview.targetCats),
      reason: kind === 'thread_policy' ? (baseKind ?? kind) : kind,
      unavailable: cats(preview.unavailableTargets),
      requiresConfirmation: preview.requiresConfirmation,
    };
  };

  async function forThread(threadId: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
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
    sendJson(res, 200, present(preview));
  }

  async function forNewThread(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson(req);
    if (typeof body.text !== 'string' || body.text.length > PREVIEW_MAX_CHARS)
      throw new HttpError(400, 'bad_request', `text must be a string of at most ${PREVIEW_MAX_CHARS} characters`);
    const preferredCats = optionalPreferredCats(body.preferredCats) ?? defaultNewConversationPreferredCats(s);
    let preview;
    try {
      preview = await previewNewThreadRouting(s.upstream, preferredCats, body.text);
    } catch (error) {
      throw upstreamFailure(error);
    }
    sendJson(res, 200, present(preview));
  }

  return { forThread, forNewThread };
}
