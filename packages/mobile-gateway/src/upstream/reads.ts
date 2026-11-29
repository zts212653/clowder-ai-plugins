/** The upstream REST reads the gateway uses (shapes checked against cat-cafe revision 04099914). */

import type { UpstreamMessage } from '../model/messages.js';
import type { UpstreamDecisionItem } from '../model/needs-you.js';
import type { FrontDeskRecord, UpstreamCat, UpstreamExecution, UpstreamGroup, UpstreamThread } from '../state/store.js';
import { query, UpstreamError, type UpstreamClient } from './http.js';

export interface MessagePage {
  readonly messages: UpstreamMessage[];
  readonly hasMore: boolean;
  /** `timestamp:id` of the oldest message on the page, for the next `before`. */
  readonly historyPageCursor: string | null;
}

const DECISION_PAGE = 20; // the API's maximum page size
const DECISION_MAX_PAGES = 3;

export async function readCats(upstream: UpstreamClient): Promise<UpstreamCat[]> {
  return (await upstream.json<{ cats?: UpstreamCat[] }>('GET', '/api/cats')).cats ?? [];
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

/** The owner's hand-made groups (`{id: 'attention_…', name?, threadIds}`); no socket event announces changes. */
export async function readGroups(upstream: UpstreamClient): Promise<UpstreamGroup[]> {
  return (await upstream.json<{ groups?: UpstreamGroup[] }>('GET', '/api/config/thread-attention')).groups ?? [];
}

export async function readExecutions(upstream: UpstreamClient): Promise<UpstreamExecution[]> {
  return (await upstream.json<{ executions?: UpstreamExecution[] }>('GET', '/api/executions/active?scope=all')).executions ?? [];
}

/** Owner-local decisions and @-mentions (needs the session; the identity header alone gets 401). */
export async function readDecisions(upstream: UpstreamClient): Promise<UpstreamDecisionItem[]> {
  const items: UpstreamDecisionItem[] = [];
  for (let page = 0; page < DECISION_MAX_PAGES; page++) {
    const res = await upstream.json<{ items?: UpstreamDecisionItem[]; page?: { hasMore?: boolean } }>(
      'GET',
      `/api/concierge/work/decisions${query({ view: 'unified', includeUserMentions: 'true', limit: DECISION_PAGE, offset: page * DECISION_PAGE })}`,
    );
    items.push(...(res.items ?? []));
    if (!res.page?.hasMore) break;
  }
  return items;
}

/**
 * The owner's front desk. `GET /api/concierge/thread` only looks the carrier up (it never creates
 * or repairs it); when it answers `{threadId: null}` the front desk has never been opened and the
 * gateway reports none rather than calling `POST /api/concierge/thread`, which would create an
 * owner-visible conversation and rewrite its title and routing without the owner.
 */
export async function readFrontDesk(upstream: UpstreamClient): Promise<FrontDeskRecord | null> {
  const found = await upstream.json<{ threadId?: string | null }>('GET', '/api/concierge/thread');
  if (typeof found.threadId !== 'string' || !found.threadId) return null;
  let config: { displayName?: unknown; dutyCatProfileId?: unknown } = {};
  try {
    config = (await upstream.json<{ config?: typeof config }>('GET', '/api/concierge/config')).config ?? {};
  } catch {
    // The conversation is still the front desk; name and duty cat fall back to the thread.
  }
  return {
    threadId: found.threadId,
    displayName: typeof config.displayName === 'string' && config.displayName.trim() ? config.displayName.trim() : null,
    dutyCatId: typeof config.dutyCatProfileId === 'string' && config.dutyCatProfileId ? config.dutyCatProfileId : null,
  };
}

export async function readMessages(upstream: UpstreamClient, threadId: string, limit: number, before?: string): Promise<MessagePage> {
  const res = await upstream.json<{ messages?: UpstreamMessage[]; hasMore?: boolean; historyPageCursor?: string | null }>(
    'GET',
    `/api/messages${query({ threadId, limit, before })}`,
  );
  return { messages: res.messages ?? [], hasMore: Boolean(res.hasMore), historyPageCursor: res.historyPageCursor ?? null };
}

/** Page back through one thread until the window start (or the page budget) is reached. */
export async function readSince(
  upstream: UpstreamClient,
  threadId: string,
  since: number,
  options: { pageSize: number; maxPages: number; onPage: (messages: UpstreamMessage[]) => void; stopped: () => boolean },
): Promise<void> {
  let before: string | undefined;
  for (let page = 0; page < options.maxPages && !options.stopped(); page++) {
    const res = await readMessages(upstream, threadId, options.pageSize, before);
    options.onPage(res.messages);
    const oldest = Math.min(...res.messages.map((m) => m.timestamp));
    if (!res.hasMore || !res.historyPageCursor || !res.messages.length || oldest < since) return;
    before = res.historyPageCursor;
  }
}
