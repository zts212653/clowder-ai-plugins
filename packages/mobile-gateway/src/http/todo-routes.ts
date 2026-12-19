import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DeviceRecord } from '../pairing/devices.js';
import type { RawResponse } from '../upstream/http.js';
import { HttpError, readJson, sendError, str } from './io.js';
import type { RouteServices } from './routes.js';

/** Matches Cat Café host bodyLimit for batch owner-attention actions (`domains/attention/routes.ts`). */
const ATTENTION_ACTION_MAX_BYTES = 2 * 1024 * 1024;
/** Safe single-segment id validator: non-empty, no slashes, traversal, or control characters. */
const CONTROL_OR_SLASH = /[\r\n\0/\\]/;

const ITEM_ATTEMPT_PARAMS = new Set(['intent', 'decisionId', 'selectedDraftIds', 'decisionDigest', 'operationId']);
const SETTLED_PAGE_PARAMS = new Set(['limit', 'cursor', 'producer', 'resolution']);
const PERSONAL_VIEWS = new Set(['visible', 'ignored']);
const MENTION_PERIODS = new Set(['recent', 'today', 'week', 'earlier', 'handled', 'all']);

export interface TodoRouteGuards {
  /** A request body is read after the key check: a revoke may have landed meanwhile. */
  readonly requireNotRevoked: (device: DeviceRecord) => void;
}

function safeId(raw: string, label: string, max = 600): string {
  const value = str(raw, max)?.trim();
  if (!value || value === '.' || value === '..' || CONTROL_OR_SLASH.test(value)) {
    throw new HttpError(400, 'bad_request', `Invalid ${label}`);
  }
  return value;
}

function pickAllowedQuery(url: URL, allowed: ReadonlySet<string>): string {
  const out = new URLSearchParams();
  for (const [key, value] of url.searchParams.entries()) {
    if (!allowed.has(key)) throw new HttpError(400, 'bad_request', `Unsupported query parameter: ${key}`);
    out.set(key, value);
  }
  const encoded = out.toString();
  return encoded ? `?${encoded}` : '';
}

function sendUpstreamRaw(res: ServerResponse, upstreamRes: RawResponse, options: { passCacheHeaders?: boolean } = {}): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  const etag = typeof upstreamRes.headers.etag === 'string' ? upstreamRes.headers.etag : undefined;
  const cacheControl =
    options.passCacheHeaders && typeof upstreamRes.headers['cache-control'] === 'string'
      ? upstreamRes.headers['cache-control']
      : 'no-store';

  if (upstreamRes.status === 204 || upstreamRes.status === 304) {
    res.writeHead(upstreamRes.status, {
      ...(options.passCacheHeaders && etag ? { etag } : {}),
      'cache-control': cacheControl,
    });
    res.end();
    return;
  }

  // Map opaque 5xx (other than 503 which carries structured codes like APPROVAL_HISTORY_PREPARING) to 502.
  if (upstreamRes.status >= 500 && upstreamRes.status !== 503) {
    sendError(res, 502, 'upstream_error', `Cat Café answered ${upstreamRes.status}`);
    return;
  }

  const contentType =
    typeof upstreamRes.headers['content-type'] === 'string' && upstreamRes.headers['content-type'].trim()
      ? upstreamRes.headers['content-type']
      : 'application/json; charset=utf-8';

  res.writeHead(upstreamRes.status, {
    'content-type': contentType,
    'cache-control': cacheControl,
    ...(options.passCacheHeaders && etag ? { etag } : {}),
    'content-length': upstreamRes.body.length,
  });
  res.end(upstreamRes.body);
}

/**
 * Explicit allowlisted passthrough routes for mobile To-do, Approval Hub, runtime shell-copy,
 * and Batch 1 approval producers (F128 / F139 / F221).
 *
 * Never a generic reverse proxy: every path, method, and query parameter is explicitly enumerated,
 * authenticated with the paired device key, and forwarded with the owner's loopback Hub session,
 * CSRF token, and loopback Origin on writes. Upstream JSON payloads are preserved losslessly.
 */
export function createTodoRoutes(s: RouteServices, guards: TodoRouteGuards) {
  const writeOrigin = (): string => new URL(s.webBase).origin;

  async function forwardGet(
    upstreamPath: string,
    res: ServerResponse,
    options: { headers?: Record<string, string>; passCacheHeaders?: boolean } = {},
  ): Promise<void> {
    let upstreamRes: RawResponse;
    try {
      upstreamRes = await s.upstream.forward('GET', upstreamPath, { headers: options.headers });
    } catch {
      throw new HttpError(503, 'upstream_unavailable', 'Cat Café is not reachable on this Mac right now');
    }
    sendUpstreamRaw(res, upstreamRes, { passCacheHeaders: options.passCacheHeaders });
  }

  async function forwardPost(
    upstreamPath: string,
    device: DeviceRecord,
    req: IncomingMessage,
    res: ServerResponse,
    options: { maxBytes?: number; notifyHome?: boolean } = {},
  ): Promise<void> {
    const body = await readJson(req, options.maxBytes);
    guards.requireNotRevoked(device);
    let upstreamRes: RawResponse;
    try {
      upstreamRes = await s.upstream.forward('POST', upstreamPath, {
        body,
        headers: { origin: writeOrigin() },
      });
    } catch {
      throw new HttpError(503, 'upstream_unavailable', 'Cat Café is not reachable on this Mac right now');
    }
    if (options.notifyHome !== false && upstreamRes.status >= 200 && upstreamRes.status < 300) {
      s.sync.homeData.soon();
    }
    sendUpstreamRaw(res, upstreamRes);
  }

  /** `GET /v1/todo` (`?fresh=1` optional) → `GET /api/owner-attention`. */
  async function ownerAttention(url: URL, res: ServerResponse): Promise<void> {
    let fresh = false;
    for (const [key, value] of url.searchParams.entries()) {
      if (key !== 'fresh' || value !== '1') {
        throw new HttpError(400, 'bad_request', 'Only optional ?fresh=1 is supported');
      }
      fresh = true;
    }
    return forwardGet(fresh ? '/api/owner-attention?fresh=1' : '/api/owner-attention', res);
  }

  /** `GET /v1/todo/items/:id` → `GET /api/owner-attention/items/:id` (with allowlisted attempt params). */
  async function ownerAttentionItem(rawId: string, url: URL, res: ServerResponse): Promise<void> {
    const id = safeId(rawId, 'item id');
    const qs = pickAllowedQuery(url, ITEM_ATTEMPT_PARAMS);
    return forwardGet(`/api/owner-attention/items/${encodeURIComponent(id)}${qs}`, res);
  }

  /** `POST /v1/todo/actions` → `POST /api/owner-attention/actions`. */
  async function ownerAttentionActions(device: DeviceRecord, req: IncomingMessage, res: ServerResponse): Promise<void> {
    return forwardPost('/api/owner-attention/actions', device, req, res, { maxBytes: ATTENTION_ACTION_MAX_BYTES });
  }

  /** `GET /v1/approval-hub/pending` → `GET /api/approval-hub/pending` (carries manifest with cardContractVersion). */
  async function approvalHubPending(res: ServerResponse): Promise<void> {
    return forwardGet('/api/approval-hub/pending', res);
  }

  /** `GET /v1/approval-hub/settled/page` → `GET /api/approval-hub/settled/page` (paginated Handled approvals). */
  async function approvalHubSettledPage(url: URL, res: ServerResponse): Promise<void> {
    const qs = pickAllowedQuery(url, SETTLED_PAGE_PARAMS);
    return forwardGet(`/api/approval-hub/settled/page${qs}`, res);
  }

  /**
   * `GET /v1/todo/history/mentions` → read-only `GET /api/concierge/work/decisions?view=unified&includeUserMentions=true&...`
   * for the Handled `@`s and Ignored tabs. Strictly read-only GET; never creates or writes concierge threads.
   */
  async function handledMentions(url: URL, res: ServerResponse): Promise<void> {
    const out = new URLSearchParams({
      view: 'unified',
      includeUserMentions: 'true',
    });
    for (const [key, value] of url.searchParams.entries()) {
      if (key === 'personalView') {
        if (!PERSONAL_VIEWS.has(value)) throw new HttpError(400, 'bad_request', 'Invalid personalView');
        out.set('personalView', value);
      } else if (key === 'mentionPeriod') {
        if (!MENTION_PERIODS.has(value)) throw new HttpError(400, 'bad_request', 'Invalid mentionPeriod');
        out.set('mentionPeriod', value);
      } else if (key === 'offset' || key === 'limit') {
        const n = Number(value);
        if (!Number.isInteger(n) || n < 0 || (key === 'limit' && (n < 1 || n > 100))) {
          throw new HttpError(400, 'bad_request', `Invalid ${key}`);
        }
        out.set(key, String(n));
      } else {
        throw new HttpError(400, 'bad_request', `Unsupported query parameter: ${key}`);
      }
    }
    if (!out.has('personalView')) out.set('personalView', 'visible');
    if (!out.has('mentionPeriod')) out.set('mentionPeriod', 'handled');
    if (!out.has('offset')) out.set('offset', '0');
    if (!out.has('limit')) out.set('limit', '20');
    return forwardGet(`/api/concierge/work/decisions?${out.toString()}`, res);
  }

  /** `POST /v1/todo/history/mentions/restore` → `POST /api/concierge/work/mentions/restore` (put handled `@` back on To-do). */
  async function restoreHandledMention(device: DeviceRecord, req: IncomingMessage, res: ServerResponse): Promise<void> {
    return forwardPost('/api/concierge/work/mentions/restore', device, req, res);
  }

  /** `GET /v1/ui/shell-copy` → `GET /api/ui/shell-copy` (ETag + If-None-Match 304). */
  async function shellCopy(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const inm = req.headers['if-none-match'];
    const headers = typeof inm === 'string' && inm.trim() && inm.length <= 256 ? { 'if-none-match': inm.trim() } : undefined;
    return forwardGet('/api/ui/shell-copy', res, { headers, passCacheHeaders: true });
  }

  /** `GET /v1/config/thread-attention` → `GET /api/config/thread-attention` (F128 group options). */
  async function threadAttentionConfig(res: ServerResponse): Promise<void> {
    return forwardGet('/api/config/thread-attention', res);
  }

  /** `GET /v1/cats/metadata` → `GET /api/cats` (full cat catalog for F128 effort & provider metadata). */
  async function catsMetadata(res: ServerResponse): Promise<void> {
    return forwardGet('/api/cats', res);
  }

  /** `GET /v1/conversations/:id/draft` → `GET /api/threads/:id/composer-draft` (Drafts group full-text read). */
  async function conversationDraft(rawThreadId: string, res: ServerResponse): Promise<void> {
    const threadId = safeId(rawThreadId, 'conversation id', 300);
    return forwardGet(`/api/threads/${encodeURIComponent(threadId)}/composer-draft`, res);
  }

  // --- F128 Thread Proposals ---
  async function getThreadProposal(rawId: string, res: ServerResponse): Promise<void> {
    const id = safeId(rawId, 'proposal id');
    return forwardGet(`/api/proposals/${encodeURIComponent(id)}`, res);
  }

  async function decideThreadProposal(
    rawId: string,
    action: 'approve' | 'reject' | 'request-revision',
    device: DeviceRecord,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const id = safeId(rawId, 'proposal id');
    return forwardPost(`/api/proposals/${encodeURIComponent(id)}/${action}`, device, req, res);
  }

  async function requestRoundRevision(device: DeviceRecord, req: IncomingMessage, res: ServerResponse): Promise<void> {
    return forwardPost('/api/proposals/request-revision', device, req, res);
  }

  // --- F139 Schedule Mutation Proposals ---
  async function getScheduleProposal(rawId: string, res: ServerResponse): Promise<void> {
    const id = safeId(rawId, 'schedule proposal id');
    return forwardGet(`/api/schedule-proposals/${encodeURIComponent(id)}`, res);
  }

  async function decideScheduleProposal(
    rawId: string,
    action: 'approve' | 'reject',
    device: DeviceRecord,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const id = safeId(rawId, 'schedule proposal id');
    return forwardPost(`/api/schedule-proposals/${encodeURIComponent(id)}/${action}`, device, req, res);
  }

  // --- F221 Taste Proposals ---
  async function getTasteProposal(rawId: string, preview: boolean, res: ServerResponse): Promise<void> {
    const id = safeId(rawId, 'taste proposal id');
    const suffix = preview ? '/decision-preview' : '';
    return forwardGet(`/api/taste-proposals/${encodeURIComponent(id)}${suffix}`, res);
  }

  async function decideTasteProposal(
    rawId: string,
    action: 'approve' | 'reject',
    device: DeviceRecord,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const id = safeId(rawId, 'taste proposal id');
    return forwardPost(`/api/taste-proposals/${encodeURIComponent(id)}/${action}`, device, req, res);
  }

  type OriginalProducer = 'session-handoff' | 'profile-updates';

  function getOriginalProposal(producer: OriginalProducer, rawId: string, res: ServerResponse): Promise<void> {
    const id = safeId(rawId, 'original proposal id');
    return forwardGet(`/api/${producer}/${encodeURIComponent(id)}`, res);
  }

  function decideOriginalProposal(
    producer: OriginalProducer,
    rawId: string,
    action: 'approve' | 'reject',
    device: DeviceRecord,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const id = safeId(rawId, 'original proposal id');
    return forwardPost(`/api/${producer}/${encodeURIComponent(id)}/${action}`, device, req, res);
  }

  return {
    getOriginalProposal,
    decideOriginalProposal,
    ownerAttention,
    ownerAttentionItem,
    ownerAttentionActions,
    approvalHubPending,
    approvalHubSettledPage,
    handledMentions,
    restoreHandledMention,
    shellCopy,
    threadAttentionConfig,
    catsMetadata,
    conversationDraft,
    getThreadProposal,
    decideThreadProposal,
    requestRoundRevision,
    getScheduleProposal,
    decideScheduleProposal,
    getTasteProposal,
    decideTasteProposal,
  };
}
