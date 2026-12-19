/** The upstream REST reads the gateway uses (shapes checked against cat-cafe revision 04099914; toolEvents and bubbleCli at 7b7d2eb5ce). */

import { HOME_DATA_LIMIT } from '../constants.js';
import { parseHomeData, type HomeData } from '../model/home-data.js';
import type { OwnerLabel } from '../model/labels.js';
import type { UpstreamMessage } from '../model/messages.js';
import { parseUpstreamProposal, type UpstreamProposal } from '../model/proposals.js';
import type { UpstreamCat, UpstreamExecution, UpstreamGroup, UpstreamThread } from '../state/store.js';
import { query, UpstreamError, type UpstreamClient } from './http.js';

export interface MessagePage {
  readonly messages: UpstreamMessage[];
  readonly hasMore: boolean;
  /** `timestamp:id` of the oldest message on the page, for the next `before`. */
  readonly historyPageCursor: string | null;
}

export async function readCats(upstream: UpstreamClient): Promise<UpstreamCat[]> {
  return (await upstream.json<{ cats?: UpstreamCat[] }>('GET', '/api/cats')).cats ?? [];
}

/** The owner's custom cat display order (`GET /api/config/cat-order`); empty when unset or unsupported. */
export async function readCatOrder(upstream: UpstreamClient): Promise<string[]> {
  try {
    const res = await upstream.json<{ catOrder?: unknown }>('GET', '/api/config/cat-order');
    return Array.isArray(res?.catOrder) ? res.catOrder.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

/** Create a new conversation on the host (`POST /api/threads`), idempotent when `idempotencyKey` is given. */
export async function createThread(
  upstream: UpstreamClient,
  input: { idempotencyKey?: string; title?: string; preferredCats?: readonly string[] },
): Promise<UpstreamThread> {
  const body: Record<string, unknown> = {};
  if (input.idempotencyKey) body.idempotencyKey = input.idempotencyKey;
  if (input.title) body.title = input.title;
  if (input.preferredCats && input.preferredCats.length > 0) body.preferredCats = [...input.preferredCats];
  return upstream.json<UpstreamThread>('POST', '/api/threads', body);
}

/** Full thread objects (with parentThreadId and pinned); the sidebar view lacks the parent link. */
export async function readThreads(upstream: UpstreamClient): Promise<UpstreamThread[]> {
  return (await upstream.json<{ threads?: UpstreamThread[] }>('GET', '/api/threads')).threads ?? [];
}

export async function readThread(upstream: UpstreamClient, threadId: string): Promise<UpstreamThread | null> {
  try {
    return await upstream.json<UpstreamThread>('GET', `/api/threads/${encodeURIComponent(threadId)}`);
  } catch (error) {
    if (error instanceof UpstreamError && error.status === 404) return null;
    throw error;
  }
}

/** Live status of one F128 thread proposal (`GET /api/proposals/:proposalId`); null when not found. */
export async function readProposal(upstream: UpstreamClient, proposalId: string): Promise<UpstreamProposal | null> {
  try {
    const res = await upstream.json<{ proposal?: unknown } | Record<string, unknown> | null>(
      'GET',
      `/api/proposals/${encodeURIComponent(proposalId)}`,
    );
    const raw = res && typeof res === 'object' && 'proposal' in res ? (res as { proposal?: unknown }).proposal : res;
    return parseUpstreamProposal(raw);
  } catch (error) {
    if (error instanceof UpstreamError && (error.status === 404 || error.status === 403)) return null;
    throw error;
  }
}

/** The owner's thread labels: a bare array `[{id, name, color, sortOrder, createdBy, createdAt}]` (about 2 KB). */
export async function readLabels(upstream: UpstreamClient): Promise<OwnerLabel[]> {
  const labels = await upstream.json<unknown>('GET', '/api/labels');
  return Array.isArray(labels) ? labels.filter((l): l is OwnerLabel => typeof (l as OwnerLabel | null)?.id === 'string') : [];
}

/** The owner's hand-made groups (`{id: 'attention_…', name?, threadIds}`); no socket event announces changes. */
export async function readGroups(upstream: UpstreamClient): Promise<UpstreamGroup[]> {
  return (await upstream.json<{ groups?: UpstreamGroup[] }>('GET', '/api/config/thread-attention')).groups ?? [];
}

export async function readExecutions(upstream: UpstreamClient): Promise<UpstreamExecution[]> {
  return (await upstream.json<{ executions?: UpstreamExecution[] }>('GET', '/api/executions/active?scope=all')).executions ?? [];
}

/**
 * The host's shared home data (owner-local, cat-cafe F124 contract v1): ranked stars and what waits for
 * the owner. Null when the host answered with a body that is not contract v1.
 */
export async function readConstellation(upstream: UpstreamClient, limit = HOME_DATA_LIMIT): Promise<HomeData | null> {
  return parseHomeData(await upstream.json<unknown>('GET', `/api/home/constellation${query({ limit })}`));
}

/**
 * When the owner last spoke in every thread he spoke in since `since` (the host's home facts, the same
 * `lastOwnerAt` its stars carry; cat-cafe F124 construction plan item 18): not ranked, not cut. Null when
 * the answer is not that shape.
 */
export async function readOwnerTimes(upstream: UpstreamClient, since: number): Promise<Array<{ threadId: string; ownerLastAt: number }> | null> {
  const body = await upstream.json<{ v?: unknown; threads?: unknown } | null>('GET', `/api/home/owner-times${query({ since })}`);
  if (body?.v !== 1 || !Array.isArray(body.threads)) return null;
  return body.threads
    .filter((t): t is { threadId: string; lastOwnerAt: number } => typeof t?.threadId === 'string' && typeof t?.lastOwnerAt === 'number')
    .map((t) => ({ threadId: t.threadId, ownerLastAt: t.lastOwnerAt }));
}

/**
 * Not now for these waiting items (three days, kept by the host); returns when they come back. The host
 * guards this write as a direct-local Hub write: besides the owner session and CSRF it wants a loopback
 * `Origin`, so the call names the local web origin (`hubOrigin`, the Hub the owner uses on this Mac).
 */
/**
 * 「忽略」 for these stale items: the host closes them like the inbox's ignore and wakes no cat. The same
 * local-write guard as Not now (owner session, CSRF, a loopback `Origin`). Returns the ids that left the
 * list (`{dismissed}`): it can hold more than were sent (older @s in the same conversation are closed with
 * them), and ids not on the list are ignored. Null when the host answered without a list of ids.
 */
export async function dismissStale(upstream: UpstreamClient, ids: readonly string[], reason: string | null, hubOrigin: string): Promise<string[] | null> {
  const res = await upstream.json<{ dismissed?: unknown } | null>('POST', '/api/home/stale/dismiss', { ids, ...(reason ? { reason } : {}) }, { origin: hubOrigin });
  const dismissed = res?.dismissed;
  return Array.isArray(dismissed) && dismissed.every((id) => typeof id === 'string') ? dismissed : null;
}

/**
 * His correction of the status cat's reading of one @ (`POST /api/home/ask/verdict`); no cat is woken. The host
 * answers 404 for an id it does not list as an @ (approvals are not judged).
 */
/**
 * His correction of one @ (cat-cafe `POST /api/home/ask/verdict`). `at` is when the host wrote it (the item's
 * `judgement.at` from then on); of his corrections of one @, the one written later has the larger `at`. Null from
 * a host older than that field, which wrote it all the same.
 */
export async function correctAsk(upstream: UpstreamClient, id: string, needsOwner: boolean, hubOrigin: string): Promise<{ at: number | null }> {
  const res = await upstream.json<Record<string, unknown> | null>('POST', '/api/home/ask/verdict', { id, needsOwner }, { origin: hubOrigin });
  return { at: typeof res?.at === 'number' && Number.isFinite(res.at) ? res.at : null };
}

/** The host's routing preview for a thread (cat-cafe `POST /api/routing/preview`), the fields the gateway reads. */
export interface RoutingPreview {
  readonly targetCats: readonly string[];
  readonly reason: { readonly kind: string; readonly baseKind?: string };
  readonly unavailableTargets: readonly string[];
  readonly requiresConfirmation: boolean;
}

const isIdList = (v: unknown): v is string[] => Array.isArray(v) && v.every((id) => typeof id === 'string' && id.length > 0);

function parseRoutingPreview(res: Record<string, unknown> | null): RoutingPreview {
  const reason = res?.reason as { kind?: unknown; baseKind?: unknown } | undefined;
  const unavailable = res?.unavailableTargets ?? [];
  if (!isIdList(res?.targetCats) || typeof reason?.kind !== 'string' || !isIdList(unavailable))
    throw new UpstreamError(502, res, 'Cat Café answered a routing preview of an unknown shape');
  return {
    targetCats: res.targetCats,
    reason: { kind: reason.kind, ...(typeof reason.baseKind === 'string' ? { baseKind: reason.baseKind } : {}) },
    unavailableTargets: unavailable,
    requiresConfirmation: res.requiresConfirmation === true,
  };
}

/** Whom the host would send this text to in this thread now (read-only, the desktop composer's own preview). */
export async function previewRouting(upstream: UpstreamClient, threadId: string, content: string): Promise<RoutingPreview> {
  const res = await upstream.json<Record<string, unknown> | null>('POST', '/api/routing/preview', { scope: 'thread', threadId, content });
  return parseRoutingPreview(res);
}

/** Whom the host would send this text to in a prospective new thread with `preferredCats` (read-only). */
export async function previewNewThreadRouting(
  upstream: UpstreamClient,
  preferredCats: readonly string[],
  content: string,
): Promise<RoutingPreview> {
  const res = await upstream.json<Record<string, unknown> | null>('POST', '/api/routing/preview', {
    scope: 'new-thread',
    preferredCats: [...preferredCats],
    content,
  });
  return parseRoutingPreview(res);
}

export async function snoozeWaiting(upstream: UpstreamClient, ids: readonly string[], hubOrigin: string): Promise<number> {
  const res = await upstream.json<{ snoozedUntil?: unknown } | null>('POST', '/api/home/waiting/snooze', { ids }, { origin: hubOrigin });
  const until = res?.snoozedUntil;
  if (typeof until !== 'number' || !Number.isFinite(until)) throw new UpstreamError(502, res, 'Cat Café snoozed without saying until when');
  return until;
}

export async function readMessages(upstream: UpstreamClient, threadId: string, limit: number, before?: string): Promise<MessagePage> {
  const res = await upstream.json<{ messages?: UpstreamMessage[]; hasMore?: boolean; historyPageCursor?: string | null }>(
    'GET',
    `/api/messages${query({ threadId, limit, before })}`,
  );
  return { messages: res.messages ?? [], hasMore: Boolean(res.hasMore), historyPageCursor: res.historyPageCursor ?? null };
}

/** The host reads at most this many messages by id at once. */
const IDS_PER_READ = 50;

/** Exactly these messages of one thread (the host's `messageIds`); missing ones are left out. */
export async function readMessagesById(upstream: UpstreamClient, threadId: string, ids: readonly string[]): Promise<UpstreamMessage[]> {
  const out: UpstreamMessage[] = [];
  for (let i = 0; i < ids.length; i += IDS_PER_READ) {
    const chunk = ids.slice(i, i + IDS_PER_READ);
    const res = await upstream.json<{ messages?: UpstreamMessage[] }>('GET', `/api/messages${query({ threadId, messageIds: chunk.join(','), limit: chunk.length })}`);
    out.push(...(res.messages ?? []));
  }
  return out;
}

const FIND_NEAR = 5;
const FIND_PAGE = 50;
const FIND_MAX_PAGES = 10;

/**
 * One message of a thread with its tool events. The host has no single-message read at 7b7d2eb5ce, so
 * this reads the few messages up to its timeline time when that is known (plain-timestamp `before` is
 * exclusive, hence +1), then pages back from the newest.
 */
export async function findMessage(upstream: UpstreamClient, threadId: string, messageId: string, near: number | null): Promise<UpstreamMessage | null> {
  if (near !== null) {
    const page = await readMessages(upstream, threadId, FIND_NEAR, String(near + 1));
    const hit = page.messages.find((m) => m.id === messageId);
    if (hit) return hit;
  }
  let before: string | undefined;
  for (let page = 0; page < FIND_MAX_PAGES; page++) {
    const res = await readMessages(upstream, threadId, FIND_PAGE, before);
    const hit = res.messages.find((m) => m.id === messageId);
    if (hit) return hit;
    if (!res.hasMore || !res.historyPageCursor) return null;
    before = res.historyPageCursor;
  }
  return null;
}
