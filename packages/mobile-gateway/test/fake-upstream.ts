import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server as SocketServer } from 'socket.io';
import { formBody, readForm, storeUploads, type FakeFile } from './fake-multipart.ts';

/**
 * A tiny stand-in for the Cat Café API (REST + socket.io) with the shapes the gateway reads at 04099914;
 * thread `bubbleCli`, message `toolEvents` and the composer draft as at 7b7d2eb5ce; the home data as in
 * the cat-cafe F124 data contract v1.
 */
export interface FakeState {
  threads: any[];
  messages: Map<string, any[]>;
  executions: any[];
  groups: any[];
  cats: any[];
  /** Custom desktop cat order (`GET /api/config/cat-order`). */
  catOrder?: string[];
  /**
   * The body of `GET /api/home/constellation` (build stars with `hostStar`). Left out: the host's own
   * contract sample (`HOST_SAMPLE`); null: 404, like a host older than the contract. Waiting items
   * snoozed through the fake are left out, as the host does.
   */
  constellation?: any;
  /** `GET /api/home/owner-times` threads `[{threadId, lastOwnerAt}]` (construction plan item 18); left out, the route is 404 (an older host). */
  ownerTimes?: Array<{ threadId: string; lastOwnerAt: number }>;
  /** Answer `GET /api/home/constellation` with this status instead; 503 is the host's "reader not wired yet". */
  constellationStatus?: number;
  /** Answer `GET /api/labels` with this status instead (the labels read failing). */
  labelsStatus?: number;
  /**
   * Runs after a labels read's answer was made (status and list as of the request) and before it is sent:
   * a promise holds it, so an old read can land after newer ones.
   */
  holdLabels?: () => Promise<void> | undefined;
  /** Runs when a labels read arrives, before the host looks at the labels: a promise makes the host serve it later. */
  holdBeforeLabels?: () => Promise<void> | undefined;
  /** The same for a read of one thread (`GET /api/threads/:id`) and of the whole list (`GET /api/threads`). */
  holdBeforeThread?: (threadId: string) => Promise<void> | undefined;
  /** Runs after a read-position request is recorded, before it is answered (its index in `readAcks`): a promise holds it. */
  holdReadAck?: (index: number) => Promise<void> | undefined;
  /** Answer the read-position request at this index with this status instead (503: the host is busy). */
  readAckStatus?: (index: number) => number | undefined;
  /** Answer the read-position request at this index with this body instead (nothing moved: not delivered yet). */
  readAckAnswer?: (index: number) => { advanced: boolean; caughtUp: boolean; handledMention: boolean } | undefined;
  holdBeforeThreads?: () => Promise<void> | undefined;
  /** Runs when a thread PATCH arrives, before the host applies it: a promise makes the host apply it later. */
  holdBeforePatch?: (threadId: string) => Promise<void> | undefined;
  /** Answer a thread PATCH with this status instead (undefined: as usual). */
  threadPatchStatus?: (threadId: string, body: any) => number | undefined;
  /** Answer a read of this thread with this status instead (undefined: as usual). */
  threadReadStatus?: (threadId: string) => number | undefined;
  /** Avatar images served by the web as `image/png`, by path (`/avatars/opus.png` is always a tiny PNG). */
  avatars?: Map<string, Buffer>;
  /** The next message send is stored, then the connection drops before the answer (a lost answer). */
  dropResponseAfterSendOnce?: boolean;
  /** Answer `POST /api/routing/preview` (cat-cafe routes/routing-preview.ts); default: no targets, `default_cat`. */
  routingPreview?: (body: any) => { status: number; body: unknown };
  /**
   * Runs when a message send arrives, before the host stores it: a promise makes the host store it later, as the
   * real host does even when the sender's connection has closed meanwhile.
   */
  holdBeforeSend?: (body: any) => Promise<void> | undefined;
  /** Refuse a `POST /api/messages` as the host would (for example an @-ed cat it cannot route to). */
  refuseSend?: (body: any) => { status: number; body: unknown } | undefined;
  /** Accepted sends still queued (`threadId` → messages): the receipt finds them, the history read does not. */
  queued?: Map<string, any[]>;
  /** Answer `GET /api/threads/:id/message-attempts/:key` instead of looking the key up. */
  receipt?: (threadId: string, key: string) => { status: number; body: unknown } | undefined;
  /** Answer `POST /api/home/stale/dismiss` with this status instead of 200. */
  dismissStatus?: number;
  /** Ids the host closes along with the ones sent (older @s in the same conversation). */
  dismissAlso?: (ids: string[]) => string[];
  /** Answer a successful dismiss with this body instead of `{dismissed}`. */
  dismissAnswer?: unknown;
  /** Answer `POST /api/home/waiting/snooze` with this status instead of 200 (a function decides per call). */
  snoozeStatus?: number | ((ids: string[]) => number);
  /** Answer `POST /api/home/ask/verdict` with this status instead (404 is the host's own for an id it does not list). */
  verdictStatus?: number;
  /** Runs after a correction is written, before it is answered: a promise holds the answer back. */
  holdVerdictAnswer?: (body: any) => Promise<void> | undefined;
  /** Hold a verdict before the host writes it (a request delayed on its way in); undefined writes at once. */
  holdVerdictWrite?: (body: any) => Promise<void> | undefined;
  /** The host's clock for writing corrections (default `Date.now`); a fixed one puts two writes in one millisecond. */
  verdictClock?: () => number;
  /** Answer a verdict with this body instead of `{id, needsOwner, at}` (one without `at` is of an unknown shape). */
  verdictAnswer?: (body: any) => unknown;
  threadAttention?: { primaryCats: Record<string, string>; primaryAvatarRefs: Record<string, string> };
  /** The owner's thread labels `{id, name, color, sortOrder, createdBy, createdAt}`; threads carry `labels: string[]`. */
  labels?: any[];
  /** Owner composer drafts by thread: `{revision, text, contentBlocks?, replyTo?, updatedAt}` (a cleared one keeps its revision). */
  drafts?: Map<string, any>;
  /** Answer every composer-draft request with this status instead (for example 404 on an older host, or 503). */
  draftStatus?: number;
  /** Runs before a draft PUT/DELETE is applied: a test can type on "another device" in between. */
  beforeDraftWrite?: (threadId: string) => void;
  cancel: (threadId: string, executionId: string, body: any) => { status: number; body: unknown };
  /** Hold every `GET /api/messages` this long before answering (to see how many run at once). */
  messagesDelayMs?: number;
  /** The socket's heartbeat (socket.io defaults 25 s and 20 s); set when the fake starts. */
  pingIntervalMs?: number;
  pingTimeoutMs?: number;
  /**
   * Files the host serves, by request path and query: `/uploads/<name>`, `/api/workspace/file/raw?…`,
   * `/api/content-publications/…/media/<n>`, `/api/works/cover/image?…`. Pictures sent with a multipart message land here too.
   */
  media?: Map<string, FakeFile>;
  /** PR2: `GET /api/artifacts?view=works&read=pages` mock pages keyed by query string or callback. */
  worksArtifacts?: (url: URL) => { artifacts: any[]; nextCursor?: string; complete?: boolean };
  /** PR2: `GET /api/content-publications/:contentRef` descriptors keyed by `contentRef` (or callback). */
  publications?: Map<string, any> | ((contentRef: string, ownerRevision?: number) => { status: number; body: unknown });
  /**
   * PR2: `POST /api/works/command` (`read` / `read-body`) HTML works keyed by `contentRef`.
   * Matches host `living-work-routes.ts` — HTML works are rejected by `/api/content-publications/*` with 400 `invalid_media`.
   */
  htmlWorks?: Map<
    string,
    {
      title: string;
      threadId: string;
      currentOwnerRevision: number;
      committerCatId?: string | null;
      creatorCatId?: string | null;
      updatedAt?: number;
      revisions: Record<number, { title?: string; html: string }>;
    }
  >;
  /** PR2: `GET /api/works/cover` answers keyed by `${contentRef}:${ownerRevision}`. */
  workCovers?: Map<string, any>;
  /** PR2: HTML/media content-review ledgers keyed by reviewId. */
  contentReviews?: Map<string, any>;
  /** PR2: Force one 409 revision_conflict on the next annotation POST for this reviewId. */
  conflictNextAnnotationOnce?: Set<string>;
  /** PR2: `GET /api/tasks` & `/api/tasks/:id` items. */
  tasks?: any[];
  /** PR2: `GET /api/entrusted-work/:taskId/owner-read` projections keyed by taskId. */
  ownerReads?: Map<string, any>;
  /** PR2: `GET /api/threads/:id/artifacts?view=works` lists keyed by threadId. */
  threadWorks?: Map<string, any[]>;
  /** PR2: Override `POST /api/tasks/:id/entrusted-work/human-terminal` response. */
  humanTerminal?: (taskId: string, body: any) => { status: number; body: unknown };
  /** PR2: Optional `execution.stop` override returned by `human-terminal` on `cancelled`. */
  humanTerminalStop?: (taskId: string) => { state: string; reasonCode: string; executionRefs?: string[] };
  /** F128 thread proposals served by `GET /api/proposals/:proposalId`. */
  proposals?: Map<string, any>;
  /** Optional status override for `GET /api/proposals/:proposalId` (e.g. 503). */
  proposalReadStatus?: (proposalId: string) => number | undefined;
  /** Optional hook awaited before sending a proposal GET response (lets tests delay an earlier pending read). */
  onProposalRead?: (proposalId: string) => Promise<void> | void;
  /** To-do Batch 1 mock handler for allowlisted attention / hub / shell-copy / producer endpoints. */
  todoRoute?: (req: {
    method: string;
    path: string;
    query: URLSearchParams;
    headers: IncomingMessage['headers'];
    body: any;
  }) => { status: number; body?: unknown; headers?: Record<string, string> } | undefined;
}

export interface FakeUpstream {
  readonly url: string;
  readonly io: SocketServer;
  readonly state: FakeState;
  readonly posts: any[];
  readonly createdThreads: any[];
  readonly cancels: any[];
  /** Labels created `{body: {name, color}, csrf, via: 'POST' | 'labelByName'}`: by `POST /api/labels` or a pin's `createIfMissing`. */
  readonly labelWrites: any[];
  /** `PATCH /api/threads/:id` bodies (with the CSRF header the gateway sent). */
  readonly threadPatches: any[];
  /** `PATCH /api/threads/:id/read` requests `{threadId, upToMessageId, csrf}` (cat-cafe routes/threads.ts: the owner's read position). */
  readonly readAcks: any[];
  /** `GET /api/threads/:id` reads, by thread id. */
  readonly threadReads: string[];
  /** `GET /api/labels` reads, by the status answered (counted when the host serves them). */
  readonly labelReads: number[];
  /** `GET /api/labels` requests that arrived (counted at once, held or not). */
  readonly labelRequests: () => number;
  /** `GET /api/executions/active` reads served. */
  readonly executionReads: () => number;
  /** `PUT`/`DELETE /api/threads/:id/composer-draft` requests `{method, threadId, body, csrf, status}`. */
  readonly draftWrites: any[];
  /** `GET /api/messages` reads `{threadId, limit, before}`, with when each started and was answered. */
  readonly messageReads: Array<{ threadId: string; limit: number; before: string | null; after?: string; messageIds?: string[]; startedAt: number; endedAt?: number }>;
  /** The most `GET /api/messages` reads that were in flight at once (since the last reset). */
  readonly messagesInFlightMax: () => number;
  resetMessagesInFlightMax(): void;
  /** Every write to /api/concierge/* (the gateway must never create the concierge conversation). */
  readonly conciergeWrites: string[];
  /** `GET /api/home/constellation` query strings, one per read. */
  readonly constellationReads: string[];
  /** `GET /api/home/owner-times` query strings, one per read (also when the route answered 404). */
  readonly ownerTimesReads: string[];
  /** `POST /api/home/waiting/snooze` requests `{body, csrf, origin, status}`. */
  readonly snoozes: any[];
  /** `POST /api/home/stale/dismiss` requests `{body, csrf, origin, status}`. */
  readonly dismissals: any[];
  /** `POST /api/home/ask/verdict` requests `{body, csrf, origin, status}`. */
  readonly verdicts: any[];
  /** `POST /api/routing/preview` bodies. */
  readonly previews: any[];
  /** `GET /api/threads/:id/message-attempts/:key` lookups. */
  readonly receipts: any[];
  /** `GET /api/proposals/:proposalId` reads. */
  readonly proposalReads: string[];
  /** Reads of served files (`media`), by request path and query. */
  readonly mediaReads: string[];
  /** PR2: `POST /api/works/command` calls (`read` / `read-body`). */
  readonly workCommands: any[];
  /** PR2: `POST /api/content-reviews/prepare` calls (asserts opening a work stays strictly read-only). */
  readonly reviewPrepares: any[];
  /** PR2: `POST /api/tasks/:id/entrusted-work/human-terminal` calls. */
  readonly humanTerminals: any[];
  /** To-do Batch 1: recorded allowlisted passthrough calls. */
  readonly todoCalls: Array<{ method: string; path: string; search: string; csrf?: string; origin?: string; ifNoneMatch?: string; body?: any }>;
  /** Socket connections made so far (the first, then one per reconnect). */
  connections(): number;
  /** Stop pinging the sockets connected now, keeping them open: a host that is gone without closing. */
  silenceHeartbeats(): Promise<void>;
  /** Forget every session, like an API restart, and drop every socket. */
  restart(): void;
  roomSize(room: string): Promise<number>;
  close(): Promise<void>;
}

/**
 * The host's synthetic contract sample (cat-cafe `packages/api/test/fixtures/f124-home-constellation-v1.json`,
 * copied unchanged): 14 stars over threads `fixture-thread-1` … `-14`, every `why` kind, a pinned star
 * with no status and no owner time, running moons, one mention and one approval.
 */
export const HOST_SAMPLE = JSON.parse(readFileSync(new URL('./f124-home-constellation-v1.json', import.meta.url), 'utf8'));

const SAMPLE_TIME_KEYS = new Set(['generatedAt', 'lastActiveAt', 'ownerLastAt', 'asOf', 'writtenAt', 'oldestAt', 'at']);

/**
 * The sample as if the host had generated it at `generatedAt`: every time in it moved by the same amount, so
 * nothing changes between its parts. The sample's own times are fixed (2026-12-05); the gateway reads back
 * only threads active in its activity window, so a test that reads the sample as it is goes red once that
 * date is older than the window.
 */
export function hostSampleAt(generatedAt: number): any {
  const shift = generatedAt - HOST_SAMPLE.generatedAt;
  const move = (value: unknown, key?: string): unknown => {
    if (Array.isArray(value)) return value.map((v) => move(v, key));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, move(v, k)]));
    return typeof value === 'number' && key && SAMPLE_TIME_KEYS.has(key) ? value + shift : value;
  };
  return move(HOST_SAMPLE);
}

/**
 * The host's `labelByName` toggle (cat-cafe #7880), run on one thread under the owner's label lock. The
 * body is strict: `{name (1-20 after trim), present, createIfMissing?: {color: '#RRGGBB'}}`. present:
 * a thread carrying any label with that name stays as it is, else the first one in the owner's list is
 * added (created first with `createIfMissing`, else 404 'Label not found'). absent: every label with that
 * name leaves. More than 20 labels is a 400. Names match exactly, as on the host.
 */
export function applyLabelByName(
  labels: any[],
  thread: { labels?: string[] },
  op: unknown,
  newId: () => string,
): { status: number; error?: string; created?: { id: string; name: string; color: string } } {
  const o = op as Record<string, unknown> | null;
  const color = (o?.createIfMissing as Record<string, unknown> | undefined)?.color;
  const name = typeof o?.name === 'string' ? o.name.trim() : '';
  const strict =
    o !== null && typeof o === 'object' && Object.keys(o).every((k) => ['name', 'present', 'createIfMissing'].includes(k)) &&
    (o.createIfMissing === undefined || (Object.keys(o.createIfMissing as object).every((k) => k === 'color') && typeof color === 'string' && /^#[0-9a-fA-F]{6}$/.test(color)));
  if (!strict || !name || name.length > 20 || typeof o!.present !== 'boolean') return { status: 400, error: 'Invalid request body' };
  const current = thread.labels ?? [];
  let matching = labels.filter((l) => l.name === name).map((l) => l.id as string);
  let created: { id: string; name: string; color: string } | undefined;
  if (o!.present && !matching.length) {
    if (typeof color !== 'string') return { status: 404, error: 'Label not found' };
    created = { id: newId(), name, color };
    labels.push({ ...created, sortOrder: labels.length, createdBy: 'default-user', createdAt: Date.now() });
    matching = [created.id];
  }
  const next = o!.present
    ? current.some((id) => matching.includes(id)) ? current : [...current, matching[0]!]
    : current.filter((id) => !matching.includes(id));
  if (next.length > 20) return { status: 400, error: 'Too many labels on thread (max 20)' };
  thread.labels = [...next];
  return { status: 200, ...(created ? { created } : {}) };
}

/** As the host's local-write guard: a write must name a loopback `Origin`. */
function loopbackOrigin(value: unknown): boolean {
  try {
    return typeof value === 'string' && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(value).hostname);
  } catch {
    return false;
  }
}

/** Three days, as the host snoozes. */
export const SNOOZE_MS = 3 * 24 * 60 * 60_000;

/**
 * One host star (contract v1); everything not given is a
 * plain star nobody is waiting in.
 */
export function hostStar(threadId: string, rank: number, extra: Record<string, unknown> & { ownerLastAt?: number | null } = {}) {
  const { ownerLastAt = null, ...rest } = extra;
  return {
    threadId,
    rank,
    score: 100 - rank,
    name: `示例星 ${rank}`,
    nameSource: 'status-cat',
    leadCatId: null,
    pinned: false,
    ownerLastAt,
    lastActiveAt: 1_795_000_000_000,
    runningCount: 0,
    waiting: null,
    why: [],
    status: null,
    kids: [],
    ...rest,
  };
}

const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');

export async function startFakeUpstream(state: FakeState): Promise<FakeUpstream> {
  let generation = 1;
  const valid = new Set<string>();
  const posts: any[] = [];
  const createdThreads: any[] = [];
  const createdByKey = new Map<string, any>();
  const cancels: any[] = [];
  const labelWrites: any[] = [];
  const threadPatches: any[] = [];
  const readAcks: any[] = [];
  const threadReads: string[] = [];
  const labelReads: number[] = [];
  let executionReads = 0;
  let labelRequests = 0;
  const draftWrites: any[] = [];
  const messageReads: Array<{ threadId: string; limit: number; before: string | null; after?: string; messageIds?: string[]; startedAt: number; endedAt?: number }> = [];
  let messagesInFlight = 0;
  let messagesInFlightMax = 0;
  const conciergeWrites: string[] = [];
  const constellationReads: string[] = [];
  const ownerTimesReads: string[] = [];
  const snoozes: any[] = [];
  const snoozed = new Set<string>();
  const dismissals: any[] = [];
  const previews: any[] = [];
  const receipts: any[] = [];
  const proposalReads: string[] = [];
  const mediaReads: string[] = [];
  const workCommands: any[] = [];
  const reviewPrepares: any[] = [];
  const humanTerminals: any[] = [];
  const todoCalls: Array<{ method: string; path: string; search: string; csrf?: string; origin?: string; ifNoneMatch?: string; body?: any }> = [];
  const dismissed = new Set<string>();
  const verdicts: any[] = [];
  /** His corrections, as the host keeps them: id → needsOwner. */
  /** His corrections as the host keeps them: the last written wins, with when it was written. */
  const corrected = new Map<string, { needsOwner: boolean; at: number }>();
  if (state.constellation === undefined) state.constellation = structuredClone(HOST_SAMPLE);
  const labels = () => (state.labels ??= []);
  const drafts = () => (state.drafts ??= new Map());
  // As the host: the store keeps companion metadata out of the HTTP shape; the owner sees the rest.
  const publicDraft = (threadId: string, d: any) => (d ? { version: 1, ownerUserId: 'default-user', threadId, ...structuredClone(d) } : null);
  const DRAFT_KEYS = new Set(['expectedRevision', 'text', 'contentBlocks', 'replyTo']);

  const tokenOf = (req: IncomingMessage) => /cat_cafe_session=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
  const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  };
  const read = async (req: IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://fake');
    const path = url.pathname;
    const avatar = path === '/avatars/opus.png' ? PNG : state.avatars?.get(path);
    if (avatar) {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(avatar);
      return;
    }
    if (path === '/api/session') {
      const token = tokenOf(req);
      if (token && valid.has(token)) return json(res, 200, { userId: 'default-user', csrfToken: `csrf-${token}` });
      const fresh = `tok${generation}-${valid.size + 1}`;
      valid.add(fresh);
      return json(res, 200, { userId: 'default-user', csrfToken: `csrf-${fresh}` }, { 'set-cookie': `cat_cafe_session=${fresh}; Path=/; HttpOnly; SameSite=Strict` });
    }
    const token = tokenOf(req);
    if (!token || !valid.has(token)) return json(res, 401, { error: 'Identity required' });
    const pubMedia = /^\/api\/content-publications\/([^/]+)\/media\/[1-9]\d*$/.exec(path);
    if (req.method === 'GET' && (path.startsWith('/uploads/') || path === '/api/workspace/file/raw' || path === '/api/works/cover/image' || Boolean(pubMedia))) {
      mediaReads.push(req.url ?? '');
      if (pubMedia) {
        const ref = decodeURIComponent(pubMedia[1]!);
        if (state.htmlWorks?.has(ref)) {
          return json(res, 400, { error: 'invalid_media' });
        }
      }
      const file = state.media?.get(req.url ?? '');
      if (!file) return json(res, 404, { error: 'not found' });
      if (pubMedia && file.type.split(';')[0]!.trim().toLowerCase() === 'text/html') {
        return json(res, 400, { error: 'invalid_media' });
      }
      const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : undefined;
      if (rangeHeader && (file.status ?? 200) === 200) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
        if (m) {
          const total = file.body.length;
          const start = m[1] ? Number(m[1]) : 0;
          const end = m[2] ? Math.min(total - 1, Number(m[2])) : total - 1;
          if (start >= total || start > end) {
            res.writeHead(416, { 'content-range': `bytes */${total}` });
            res.end();
            return;
          }
          const slice = file.body.subarray(start, end + 1);
          res.writeHead(206, {
            'content-type': file.type,
            'content-length': String(slice.length),
            'content-range': `bytes ${start}-${end}/${total}`,
            'accept-ranges': 'bytes',
            ...(file.cache ? { 'cache-control': file.cache } : {}),
          });
          res.end(slice);
          return;
        }
      }
      res.writeHead(file.status ?? 200, {
        'content-type': file.type,
        'accept-ranges': 'bytes',
        ...(file.noLength ? {} : { 'content-length': String(file.body.length) }),
        ...(file.cache ? { 'cache-control': file.cache } : {}),
      });
      res.end(file.body);
      return;
    }
    if (req.method === 'POST' && path === '/api/works/command') {
      const body = await read(req);
      workCommands.push(body);
      const threadId = typeof body.threadId === 'string' ? body.threadId.trim() : '';
      const cmd = body.command;
      if (!threadId || !cmd || typeof cmd !== 'object') {
        return json(res, 400, { error: 'invalid_request' });
      }
      const ref = cmd.reference?.contentRef;
      const rev = cmd.reference?.ownerRevision;
      const hw = typeof ref === 'string' ? state.htmlWorks?.get(ref) : undefined;
      if (!hw || !Number.isSafeInteger(rev) || rev < 1 || rev > hw.currentOwnerRevision) {
        return json(res, 404, { error: 'not_found' });
      }
      const revData = hw.revisions[rev] ?? hw.revisions[hw.currentOwnerRevision];
      if (!revData) return json(res, 404, { error: 'not_found' });
      if (cmd.action === 'read') {
        return json(res, 200, {
          reference: { contentRef: ref, ownerRevision: rev },
          currentOwnerRevision: hw.currentOwnerRevision,
          description: {
            mediaType: 'text/html',
            publicationScope: {
              kind: 'work',
              threadId: hw.threadId,
              ...(hw.creatorCatId ? { createdBy: { kind: 'cat', actorId: hw.creatorCatId } } : {}),
            },
          },
          version: { title: revData.title ?? hw.title, createdAt: hw.updatedAt ?? Date.now() },
          ...(hw.committerCatId ? { revision: { committedBy: { kind: 'cat', actorId: hw.committerCatId }, createdAt: hw.updatedAt ?? Date.now() } } : {}),
        });
      }
      if (cmd.action === 'read-body') {
        return json(res, 200, {
          reference: { contentRef: ref, ownerRevision: rev },
          mediaType: 'text/html',
          html: revData.html,
        });
      }
      return json(res, 400, { error: 'invalid_request' });
    }
    if (req.method === 'GET' && path === '/api/works/cover') {
      const ref = url.searchParams.get('contentRef') ?? '';
      const rev = url.searchParams.get('ownerRevision') ?? '';
      const cover = state.workCovers?.get(`${ref}:${rev}`);
      return cover ? json(res, 200, cover) : json(res, 404, { error: 'cover_unavailable' });
    }
    const pubDesc = path.match(/^\/api\/content-publications\/([^/]+)$/);
    if (req.method === 'GET' && pubDesc) {
      const ref = decodeURIComponent(pubDesc[1]!);
      const revParam = url.searchParams.get('ownerRevision');
      const rev = revParam ? Number(revParam) : undefined;
      if (state.htmlWorks?.has(ref)) {
        return json(res, 400, { error: 'invalid_media' });
      }
      if (typeof state.publications === 'function') {
        const ans = state.publications(ref, rev);
        return json(res, ans.status, ans.body);
      }
      const entry = state.publications?.get(ref);
      if (!entry) return json(res, 404, { error: 'not_found' });
      if (entry.asset?.mediaType === 'text/html') {
        return json(res, 400, { error: 'invalid_media' });
      }
      const chosenRev = rev ?? entry.currentOwnerRevision ?? entry.asset?.ownerRevision ?? 1;
      const body = { ...entry, asset: { ...entry.asset, ownerRevision: chosenRev } };
      return json(res, 200, body);
    }
    if (req.method === 'GET' && path === '/api/artifacts') {
      if (state.worksArtifacts) return json(res, 200, state.worksArtifacts(url));
      return json(res, 200, { artifacts: [], complete: true });
    }
    const threadArts = path.match(/^\/api\/threads\/([^/]+)\/artifacts$/);
    if (req.method === 'GET' && threadArts) {
      const tid = decodeURIComponent(threadArts[1]!);
      return json(res, 200, { threadId: tid, artifacts: state.threadWorks?.get(tid) ?? [] });
    }
    if (req.method === 'POST' && path === '/api/content-reviews/html-work') {
      const body = await read(req);
      const reviews = (state.contentReviews ??= new Map());
      const found = [...reviews.values()].find((r) => r.contentRef === body.contentRef && r.kind === 'html-work');
      return json(res, 200, { view: found ? { review: found.review } : null, author: found?.author ?? null });
    }
    if (req.method === 'POST' && path === '/api/content-reviews/resolve') {
      const body = await read(req);
      const reviews = (state.contentReviews ??= new Map());
      const found = [...reviews.values()].filter((r) => r.contentRef === body.contentRef);
      return json(res, 200, { ownerUserId: 'default-user', contexts: found.map((r) => ({ reviewId: r.review.reviewId })) });
    }
    if (req.method === 'POST' && path === '/api/content-reviews/prepare') {
      const body = await read(req);
      reviewPrepares.push(body);
      const reviews = (state.contentReviews ??= new Map());
      const contentRef = body.htmlWork?.contentRef ?? body.publication?.contentRef ?? '';
      const kind = body.htmlWork ? 'html-work' : 'publication';
      let existing = [...reviews.values()].find((r) => r.contentRef === contentRef && r.kind === kind);
      if (!existing) {
        const reviewId = `rev_demo_${reviews.size + 1}`;
        existing = {
          contentRef,
          kind,
          review: { reviewId, revision: 1, annotations: [] },
        };
        reviews.set(reviewId, existing);
      }
      return json(res, 200, { review: existing.review });
    }
    const revRead = path.match(/^\/api\/content-reviews\/([^/]+)$/);
    if (req.method === 'GET' && revRead) {
      const entry = state.contentReviews?.get(decodeURIComponent(revRead[1]!));
      return entry ? json(res, 200, { review: entry.review }) : json(res, 404, { error: { code: 'not_found' } });
    }
    const revOp = path.match(/^\/api\/content-reviews\/([^/]+)\/operations\/([^/]+)$/);
    if (req.method === 'GET' && revOp) {
      const reviewId = decodeURIComponent(revOp[1]!);
      const opId = decodeURIComponent(revOp[2]!);
      const entry = state.contentReviews?.get(reviewId);
      if (!entry) return json(res, 404, { error: { code: 'not_found' } });
      const receipt = entry.operations?.get(opId)?.receipt ?? null;
      return json(res, 200, { receipt });
    }
    const revAnnotate = path.match(/^\/api\/content-reviews\/([^/]+)\/annotations$/);
    if (req.method === 'POST' && revAnnotate) {
      const reviewId = decodeURIComponent(revAnnotate[1]!);
      const entry = state.contentReviews?.get(reviewId);
      if (!entry) return json(res, 404, { error: { code: 'not_found' } });
      const body = await read(req);
      const ops: Map<string, { fingerprint: string; receipt: any }> = (entry.operations ??= new Map());
      const fp = JSON.stringify([body.expectedRevision, body.body, body.target]);
      const priorOp = ops.get(body.operationId);
      if (priorOp) {
        if (priorOp.fingerprint !== fp) {
          return json(res, 409, { error: { code: 'operation_reused' } });
        }
        return json(res, 200, { review: entry.review, receipt: { ...priorOp.receipt, replayed: true }, replayed: true });
      }
      if (state.conflictNextAnnotationOnce?.has(reviewId)) {
        state.conflictNextAnnotationOnce.delete(reviewId);
        entry.review.revision += 1;
        return json(res, 409, { error: { code: 'revision_conflict' } });
      }
      if (body.expectedRevision !== entry.review.revision) {
        return json(res, 409, { error: { code: 'revision_conflict' } });
      }
      entry.review.revision += 1;
      entry.review.annotations.push({
        id: `ann_demo_${entry.review.annotations.length + 1}`,
        operationId: body.operationId,
        body: body.body,
        anchor: body.target,
        author: { kind: 'human', actorId: 'default-user' },
        state: 'open',
        createdAt: new Date().toISOString(),
      });
      const receipt = { reviewId, operationId: body.operationId, revision: entry.review.revision, replayed: false };
      ops.set(body.operationId, { fingerprint: fp, receipt });
      return json(res, 200, { review: entry.review, receipt, replayed: false });
    }
    if (req.method === 'GET' && path === '/api/tasks') {
      const tid = url.searchParams.get('threadId');
      const kind = url.searchParams.get('kind');
      const list = (state.tasks ?? []).filter((t) => (!tid || t.threadId === tid) && (!kind || t.kind === kind));
      return json(res, 200, { tasks: list });
    }
    const ownerReadMatch = path.match(/^\/api\/entrusted-work\/([^/]+)\/owner-read$/);
    if (req.method === 'GET' && ownerReadMatch) {
      const tid = decodeURIComponent(ownerReadMatch[1]!);
      const or = state.ownerReads?.get(tid);
      return or ? json(res, 200, { ownerRead: or }) : json(res, 404, { error: 'Not found', code: 'OWNER_READ_NOT_FOUND' });
    }
    const taskHumanTerminal = path.match(/^\/api\/tasks\/([^/]+)\/entrusted-work\/human-terminal$/);
    if (req.method === 'POST' && taskHumanTerminal) {
      const taskId = decodeURIComponent(taskHumanTerminal[1]!);
      const body = await read(req);
      humanTerminals.push({ taskId, body, csrf: req.headers['x-csrf-token'] });
      if (state.humanTerminal) {
        const ans = state.humanTerminal(taskId, body);
        return json(res, ans.status, ans.body);
      }
      const task = (state.tasks ?? []).find((t) => t.id === taskId);
      if (!task) return json(res, 404, { error: 'Task not found' });
      const or = state.ownerReads?.get(taskId);
      if (task.entrustedWork && task.entrustedWork.closure?.state !== 'open') {
        return json(res, 409, { error: 'Entrusted work is already closed', code: 'HUMAN_TERMINAL_ALREADY_CLOSED' });
      }
      if (task.entrustedWork && body.expectedRevision !== task.entrustedWork.revision) {
        return json(res, 409, { error: 'Entrusted-work revision is no longer current', code: 'HUMAN_TERMINAL_REVISION_CONFLICT' });
      }
      if (body.decision?.state === 'satisfied' && or?.execution && or.execution.state !== 'idle') {
        return json(res, 409, { error: 'This Task binding is not proven idle', code: 'HUMAN_TERMINAL_EXECUTION_NOT_IDLE' });
      }
      task.status = 'done';
      const isCancelled = body.decision?.state === 'cancelled';
      if (task.entrustedWork) {
        task.entrustedWork.revision += 1;
        task.entrustedWork.closure = { state: isCancelled ? 'cancelled' : 'satisfied' };
      }
      if (or) {
        or.envelope.revision = task.entrustedWork?.revision ?? or.envelope.revision + 1;
        or.terminal = { state: isCancelled ? 'cancelled' : 'satisfied' };
      }
      const stop = isCancelled
        ? (state.humanTerminalStop?.(taskId) ?? { state: 'stopped', reasonCode: 'exact_tracker_execution_aborted', executionRefs: ['exec_demo'] })
        : { state: 'not_requested', reasonCode: 'satisfied_decision', executionRefs: [] };
      return json(res, 200, { status: 'closed', task, execution: { stop } });
    }
    const taskCancelWait = path.match(/^\/api\/tasks\/([^/]+)\/cancel-wait$/);
    if (req.method === 'POST' && taskCancelWait) {
      const taskId = decodeURIComponent(taskCancelWait[1]!);
      const task = (state.tasks ?? []).find((t) => t.id === taskId);
      if (!task) return json(res, 404, { error: 'Task not found' });
      const hasDeploymentWait = task.kind === 'work' && task.status !== 'done' && Boolean(task.deploymentWait?.await || task.deploymentWait?.waitOutcome?.delivery === 'pending');
      const hasPluginWait = !task.entrustedWork && Boolean(task.pluginWait && !task.pluginWait.invalidated && (task.pluginWait.await || task.pluginWait.waitOutcome?.delivery === 'pending'));
      if (!hasDeploymentWait && !hasPluginWait) {
        return json(res, 409, { error: 'Task has no active wait' });
      }
      if (task.pluginWait) {
        delete task.pluginWait.await;
        task.pluginWait.invalidated = 'user_cancel';
      }
      if (task.deploymentWait) {
        delete task.deploymentWait.await;
      }
      return json(res, 200, { status: 'cancelled' });
    }
    const taskSingle = path.match(/^\/api\/tasks\/([^/]+)$/);
    if (taskSingle) {
      const taskId = decodeURIComponent(taskSingle[1]!);
      const task = (state.tasks ?? []).find((t) => t.id === taskId);
      if (!task) return json(res, 404, { error: 'Task not found' });
      if (req.method === 'GET') return json(res, 200, task);
      if (req.method === 'PATCH') {
        const body = await read(req);
        if (typeof body.title === 'string' && body.title.trim()) task.title = body.title.trim();
        if (typeof body.status === 'string') task.status = body.status;
        task.updatedAt = Date.now();
        return json(res, 200, task);
      }
    }
    if (req.method === 'GET' && path === '/api/threads') {
      await state.holdBeforeThreads?.();
      return json(res, 200, { threads: state.threads });
    }
    const single = path.match(/^\/api\/threads\/([^/]+)$/);
    if (req.method === 'GET' && single) {
      threadReads.push(decodeURIComponent(single[1]!));
      await state.holdBeforeThread?.(decodeURIComponent(single[1]!));
      const failing = state.threadReadStatus?.(decodeURIComponent(single[1]!));
      if (failing) return json(res, failing, { error: 'unavailable' });
      const t = state.threads.find((x) => x.id === decodeURIComponent(single[1]!));
      return t ? json(res, 200, t) : json(res, 404, { error: 'Thread not found' });
    }
    const readAck = path.match(/^\/api\/threads\/([^/]+)\/read$/);
    if (req.method === 'PATCH' && readAck) {
      // As the host (routes/threads.ts): the message must be in this thread (else 400); one not delivered yet, or
      // not his to read, answers with nothing moved; the position never goes back.
      const threadId = decodeURIComponent(readAck[1]!);
      const body = await read(req);
      readAcks.push({ threadId, upToMessageId: body?.upToMessageId, csrf: req.headers['x-csrf-token'] });
      const index = readAcks.length - 1;
      await state.holdReadAck?.(index);
      const status = state.readAckStatus?.(index);
      if (status) return json(res, status, { error: 'unavailable' });
      if (!state.messages.get(threadId)?.some((m) => m.id === body?.upToMessageId)) {
        return json(res, 400, { error: 'upToMessageId does not belong to this thread' });
      }
      return json(res, 200, state.readAckAnswer?.(index) ?? { advanced: true, caughtUp: true, handledMention: false });
    }
    if (req.method === 'PATCH' && single) {
      // As the host: `bubbleCli` is one of global/expanded/collapsed (7b7d2eb5ce); `labelByName` toggles a
      // label by name atomically (#7880). The host still takes a whole `labels` set from legacy callers, but
      // that write races with the desktop, so the gateway must never send one: the fake refuses it.
      const body = await read(req);
      const csrf = req.headers['x-csrf-token'];
      threadPatches.push({ threadId: decodeURIComponent(single[1]!), body, csrf });
      await state.holdBeforePatch?.(decodeURIComponent(single[1]!));
      const patchStatus = state.threadPatchStatus?.(decodeURIComponent(single[1]!), body);
      if (patchStatus) return json(res, patchStatus, { error: 'unavailable' });
      const t = state.threads.find((x) => x.id === decodeURIComponent(single[1]!));
      if (!t) return json(res, 404, { error: 'Thread not found' });
      if (body.labels !== undefined) return json(res, 400, { error: 'fake: the gateway must not write a thread\'s whole label set' });
      if (typeof body.homeExcluded === 'boolean') return json(res, 200, { id: t.id, homeExcluded: body.homeExcluded });
      if (Object.hasOwn(body, 'homeName')) return json(res, 200, { ...t, homeName: body.homeName });
      const view = body.bubbleCli;
      const title = body.title;
      if (Object.keys(body).some((k) => k !== 'bubbleCli' && k !== 'labelByName' && k !== 'title') || (view === undefined && body.labelByName === undefined && title === undefined))
        return json(res, 400, { error: 'Invalid request body' });
      if (view !== undefined && !['global', 'expanded', 'collapsed'].includes(view)) return json(res, 400, { error: 'Invalid request body' });
      if (title !== undefined && (typeof title !== 'string' || !title.trim())) return json(res, 400, { error: 'Invalid request body' });
      if (body.labelByName !== undefined) {
        const done = applyLabelByName(labels(), t, body.labelByName, () => `lbl_demo_new${labelWrites.length + 1}`);
        if (done.created) labelWrites.push({ body: { name: done.created.name, color: done.created.color }, csrf, via: 'labelByName' });
        if (done.status !== 200) return json(res, done.status, { error: done.error });
      }
      if (view !== undefined) t.bubbleCli = view;
      if (title !== undefined) t.title = title.trim();
      return json(res, 200, t);
    }
    const draftPath = path.match(/^\/api\/threads\/([^/]+)\/composer-draft$/);
    if (draftPath) {
      // As the host at 7b7d2eb5ce: revisioned compare-and-set; PUT replaces the whole draft (strict body); DELETE clears the text.
      const threadId = decodeURIComponent(draftPath[1]!);
      if (state.draftStatus) return json(res, state.draftStatus, { error: 'unavailable' });
      const current = drafts().get(threadId);
      const actualRevision = current?.revision ?? 0;
      if (req.method === 'GET') return json(res, 200, { draft: publicDraft(threadId, current), revision: actualRevision });
      const body = await read(req);
      const write = { method: req.method, threadId, body, csrf: req.headers['x-csrf-token'], status: 200 };
      draftWrites.push(write);
      const answer = (status: number, out: unknown) => {
        write.status = status;
        return json(res, status, out);
      };
      if (!Number.isInteger(body.expectedRevision) || body.expectedRevision < 0) return answer(400, { error: 'Invalid request body' });
      if (req.method === 'PUT' && (typeof body.text !== 'string' || Object.keys(body).some((k) => !DRAFT_KEYS.has(k))))
        return answer(400, { error: 'Invalid request body' });
      state.beforeDraftWrite?.(threadId);
      const revisionNow = drafts().get(threadId)?.revision ?? 0;
      if (revisionNow !== body.expectedRevision) return answer(409, { code: 'DRAFT_REVISION_MISMATCH', actualRevision: revisionNow });
      if (req.method === 'PUT') {
        const draft = {
          revision: revisionNow + 1,
          text: body.text,
          ...(body.contentBlocks ? { contentBlocks: body.contentBlocks } : {}),
          ...(body.replyTo ? { replyTo: body.replyTo } : {}),
          updatedAt: Date.now(),
        };
        drafts().set(threadId, draft);
        return answer(200, { draft: publicDraft(threadId, draft) });
      }
      if (req.method === 'DELETE') {
        drafts().set(threadId, { revision: revisionNow + 1, text: '', updatedAt: Date.now() });
        return answer(200, { cleared: true, revision: revisionNow + 1 });
      }
      return answer(404, { error: 'not found' });
    }
    if (req.method === 'GET' && path === '/api/labels') {
      labelRequests++;
      await state.holdBeforeLabels?.();
      const status = state.labelsStatus ?? 200;
      const answer = status === 200 ? structuredClone(labels()) : { error: 'unavailable' };
      labelReads.push(status);
      await state.holdLabels?.();
      return json(res, status, answer);
    }
    if (req.method === 'POST' && path === '/api/labels') {
      const body = await read(req);
      labelWrites.push({ body, csrf: req.headers['x-csrf-token'], via: 'POST' });
      if (typeof body.name !== 'string' || !body.name.trim() || !/^#[0-9a-fA-F]{6}$/.test(body.color ?? '')) return json(res, 400, { error: 'Invalid request body' });
      const label = { id: `lbl_demo_new${labelWrites.length}`, name: body.name.trim(), color: body.color, sortOrder: 0, createdBy: 'default-user', createdAt: Date.now() };
      labels().push(label);
      return json(res, 201, label);
    }
    if (req.method === 'POST' && path === '/api/threads') {
      const body = await read(req);
      createdThreads.push({ body, csrf: req.headers['x-csrf-token'] });
      const key = typeof body.idempotencyKey === 'string' ? body.idempotencyKey : null;
      if (key && createdByKey.has(key)) {
        return json(res, 200, createdByKey.get(key));
      }
      const now = Date.now();
      const thread = {
        id: `thread_demo_created_${createdThreads.length}`,
        title: typeof body.title === 'string' && body.title.trim() ? body.title.trim() : null,
        parentThreadId: null,
        pinned: false,
        labels: [],
        participants: [],
        preferredCats: Array.isArray(body.preferredCats) ? body.preferredCats : [],
        createdAt: now,
        lastActiveAt: now,
        unreadCount: 0,
      };
      state.threads.push(thread);
      if (key) createdByKey.set(key, thread);
      return json(res, 201, thread);
    }
    if (path === '/api/cats') return json(res, 200, { cats: state.cats });
    if (path === '/api/config/cat-order') return json(res, 200, { catOrder: state.catOrder ?? [] });
    if (path.startsWith('/api/concierge/') && req.method !== 'GET' && path !== '/api/concierge/work/mentions/restore') {
      conciergeWrites.push(`${req.method} ${path}`);
      return json(res, 200, { threadId: 'thread_demo_created_by_mistake' });
    }
    if (path === '/api/executions/active') {
      executionReads++;
      return json(res, 200, { scope: 'all', executions: state.executions, waits: [] });
    }
    if (req.method === 'GET' && path === '/api/config/thread-attention') {
      return json(res, 200, { groups: state.groups, aliases: {}, open: {}, ...state.threadAttention });
    }
    if (req.method === 'GET' && path === '/api/home/owner-times') {
      ownerTimesReads.push(url.search);
      if (!state.ownerTimes) return json(res, 404, { error: 'Not Found' });
      const since = Number(url.searchParams.get('since'));
      if (!Number.isFinite(since)) return json(res, 400, { error: 'Invalid query' });
      return json(res, 200, { v: 1, generatedAt: Date.now(), threads: state.ownerTimes.filter((t) => t.lastOwnerAt >= since) });
    }
    if (req.method === 'GET' && path === '/api/home/constellation') {
      constellationReads.push(url.search);
      const status = state.constellationStatus;
      if (status) return json(res, status, { error: status === 503 ? 'HOME_CONSTELLATION_NOT_READY' : 'unavailable' });
      const body = state.constellation;
      if (body === null) return json(res, 404, { error: 'not found' });
      if (!body || typeof body !== 'object') return json(res, 200, body);
      const out = { ...body };
      // As the host: the first `limit` stars (default 24), and every pinned one and home row besides.
      const limit = Number(url.searchParams.get('limit') ?? 24);
      if (Array.isArray(body.stars)) out.stars = body.stars.filter((star: any, i: number) => i < limit || star.pinned || star.onHome);
      if (Array.isArray(body.waiting)) out.waiting = body.waiting.filter((w: any) => !snoozed.has(w?.id) && !dismissed.has(w?.id));
      if (Array.isArray(body.stale)) out.stale = body.stale.filter((w: any) => !dismissed.has(w?.id));
      if (Array.isArray(body.quiet)) out.quiet = body.quiet.filter((w: any) => !dismissed.has(w?.id));
      // As the host: his corrections move an @ between the lists and keep the status cat's reason.
      for (const [id, { needsOwner, at }] of corrected) {
        const lists = ['waiting', 'stale', 'quiet'] as const;
        const from = lists.find((key) => (out[key] ?? []).some((w: any) => w.id === id));
        if (!from) continue;
        const item = out[from].find((w: any) => w.id === id);
        out[from] = out[from].filter((w: any) => w.id !== id);
        const { staleSince, ...rest } = item;
        const moved = { ...rest, ask: needsOwner && item.judgement?.needsOwner ? item.ask : null, judgement: { needsOwner, reason: item.judgement?.reason ?? '', by: 'owner', at } };
        const to = !needsOwner ? 'quiet' : staleSince ? 'stale' : 'waiting';
        out[to] = [...(out[to] ?? []), to === 'stale' ? { ...moved, staleSince } : moved];
      }
      return json(res, 200, out);
    }
    if (req.method === 'POST' && path === '/api/home/waiting/snooze') {
      const body = await read(req);
      const origin = req.headers.origin;
      const wanted = state.snoozeStatus;
      const status = !loopbackOrigin(origin) ? 403 : typeof wanted === 'function' ? wanted(body.ids ?? []) : (wanted ?? 200);
      snoozes.push({ body, csrf: req.headers['x-csrf-token'], origin, status });
      if (status === 403) return json(res, 403, { error: 'Plugin write endpoint requires direct localhost Hub access' });
      if (status !== 200) return json(res, status, { error: 'unavailable' });
      for (const id of body.ids ?? []) snoozed.add(id);
      return json(res, 200, { snoozedUntil: Date.now() + SNOOZE_MS });
    }
    if (req.method === 'POST' && path === '/api/routing/preview') {
      const body = await read(req);
      previews.push(body);
      const answer = state.routingPreview?.(body) ?? { status: 200, body: { targetCats: [], reason: { kind: 'default_cat' } } };
      return json(res, answer.status, answer.body);
    }
    if (req.method === 'POST' && path === '/api/home/stale/dismiss') {
      // As the host's next home PR describes it: owner session, CSRF and a local Origin; closes the items, wakes no cat.
      const body = await read(req);
      const origin = req.headers.origin;
      const status = !loopbackOrigin(origin) ? 403 : (state.dismissStatus ?? 200);
      dismissals.push({ body, csrf: req.headers['x-csrf-token'], origin, status });
      if (status !== 200) return json(res, status, { error: 'unavailable' });
      // As the host: what actually left the list, which can be more than was sent; ids not on it are ignored.
      const open = [...(state.constellation?.stale ?? []), ...(state.constellation?.waiting ?? []), ...(state.constellation?.quiet ?? [])];
      const listed = new Set<string>(open.filter((w: any) => !dismissed.has(w?.id)).map((w: any) => w.id));
      const sent: string[] = body.ids ?? [];
      const closed = [...new Set([...sent, ...(state.dismissAlso?.(sent) ?? [])])].filter((id) => listed.has(id));
      for (const id of closed) dismissed.add(id);
      return json(res, 200, state.dismissAnswer !== undefined ? state.dismissAnswer : { dismissed: closed });
    }
    if (req.method === 'POST' && path === '/api/home/ask/verdict') {
      // As the host: owner session, CSRF and a local Origin; only an @ it lists (not an approval); wakes no cat.
      const body = await read(req);
      const origin = req.headers.origin;
      const listed = [...(state.constellation?.waiting ?? []), ...(state.constellation?.stale ?? []), ...(state.constellation?.quiet ?? [])]
        .some((w: any) => w.id === body.id && w.kind === 'mention' && !dismissed.has(w.id));
      const status = !loopbackOrigin(origin) ? 403 : (state.verdictStatus ?? (listed ? 200 : 404));
      verdicts.push({ body, csrf: req.headers['x-csrf-token'], origin, status });
      if (status === 404) return json(res, 404, { error: 'That ask is not listed' });
      if (status !== 200) return json(res, status, { error: 'unavailable' });
      await state.holdVerdictWrite?.(body);
      // As the host: the answer says when it wrote the correction, the item's `judgement.at` from then on; a later
      // correction of the same @ gets a later time, also within one millisecond.
      const last = corrected.get(body.id)?.at;
      const now = (state.verdictClock ?? Date.now)();
      const at = last === undefined ? now : Math.max(now, last + 1);
      corrected.set(body.id, { needsOwner: body.needsOwner, at });
      await state.holdVerdictAnswer?.(body);
      return json(res, 200, state.verdictAnswer ? state.verdictAnswer(body) : { id: body.id, needsOwner: body.needsOwner, at });
    }
    if (req.method === 'GET' && path === '/api/messages') {
      const threadId = url.searchParams.get('threadId') ?? 'default';
      const limit = Number(url.searchParams.get('limit') ?? 50);
      const before = url.searchParams.get('before');
      const after = url.searchParams.get('after');
      const ids = url.searchParams.get('messageIds');
      // As the host: only one of before / after / messageIds; `messageIds` is a comma list of 1 to 50 ids.
      const read: (typeof messageReads)[number] = { threadId, limit, before, ...(after ? { after } : {}), ...(ids ? { messageIds: ids.split(',') } : {}), startedAt: Date.now() };
      messageReads.push(read);
      if ([before, after, ids].filter(Boolean).length > 1) return json(res, 400, { error: 'Invalid query' });
      messagesInFlight++;
      messagesInFlightMax = Math.max(messagesInFlightMax, messagesInFlight);
      try {
        if (state.messagesDelayMs) await new Promise((r) => setTimeout(r, state.messagesDelayMs));
        const order = (m: any) => m.timelineOrderAt ?? m.timestamp;
        const byOrder = (a: any, b: any) => order(a) - order(b) || String(a.id).localeCompare(String(b.id));
        let list = [...(state.messages.get(threadId) ?? [])].sort(byOrder);
        if (ids) {
          const wanted = new Set(ids.split(','));
          return json(res, 200, { messages: list.filter((m) => wanted.has(m.id)), hasMore: false, hasNewer: false });
        }
        if (after) {
          const [ts, id] = after.split(':');
          const newer = list.filter((m) => order(m) > Number(ts) || (id !== undefined && order(m) === Number(ts) && String(m.id) > id));
          const page = newer.slice(0, limit);
          const last = page.at(-1);
          return json(res, 200, { messages: page, hasMore: false, hasNewer: newer.length > page.length, newerPageCursor: last ? `${order(last)}:${last.id}` : null });
        }
        if (before) {
          const ts = Number(before.split(':')[0]);
          list = list.filter((m) => m.timestamp < ts);
        }
        const page = list.slice(Math.max(0, list.length - limit));
        return json(res, 200, { messages: page, hasMore: list.length > page.length, historyPageCursor: page[0] ? `${page[0].timestamp}:${page[0].id}` : null });
      } finally {
        messagesInFlight--;
        read.endedAt = Date.now();
      }
    }
    const attempt = path.match(/^\/api\/threads\/([^/]+)\/message-attempts\/([^/]+)$/);
    if (req.method === 'GET' && attempt) {
      // cat-cafe routes/message-attempt-receipt.ts: the owner's message sent with this idempotency key.
      const threadId = decodeURIComponent(attempt[1]!);
      const key = decodeURIComponent(attempt[2]!);
      receipts.push({ threadId, key });
      const given = state.receipt?.(threadId, key);
      if (given) return json(res, given.status, given.body);
      const all = [...(state.messages.get(threadId) ?? []), ...(state.queued?.get(threadId) ?? [])];
      const m = all.find((x) => x.clientMessageId === key);
      return json(res, 200, m ? { status: 'accepted', userMessage: { id: m.id, timestamp: m.timestamp } } : { status: 'unknown' });
    }
    if (req.method === 'POST' && path === '/api/messages') {
      // JSON, or multipart with pictures (cat-cafe routes/parse-multipart.ts): the same fields, files besides.
      const contentType = String(req.headers['content-type'] ?? '');
      const form = contentType.startsWith('multipart/form-data') ? await readForm(req) : null;
      const body: any = form ? formBody(form.fields) : await read(req);
      posts.push({ body, csrf: req.headers['x-csrf-token'], contentType, ...(form ? { files: form.files } : {}) });
      // As the host's schema: a message needs words (content, or a context attachment); pictures/files alone are not enough.
      const attachments = Array.isArray(body.contextAttachments) ? body.contextAttachments : [];
      if (form && !String(body.content ?? '').trim() && attachments.length === 0) return json(res, 400, { error: 'Invalid form fields' });
      const refused = state.refuseSend?.(body);
      if (refused) return json(res, refused.status, refused.body);
      await state.holdBeforeSend?.(body);
      // One message per idempotency key, whichever of two sends with it is stored first (the host's atomic admission).
      const list = state.messages.get(body.threadId) ?? [];
      let message = list.find((m) => m.clientMessageId === body.idempotencyKey);
      if (!message) {
        const at = Date.now();
        const contentBlocks = form
          ? storeUploads((state.media ??= new Map()), body.content, form.files, attachments)
          : attachments.length
            ? [
                ...(body.content ? [{ type: 'text', text: body.content }] : []),
                ...attachments.map((attachment: unknown) => ({ type: 'context_attachment', attachment })),
              ]
            : undefined;
        message = {
          id: `${String(at).padStart(16, '0')}-000001-${posts.length.toString(16).padStart(8, '0')}`,
          type: 'user',
          from: { kind: 'user', userId: 'default-user' },
          catId: null,
          content: body.content,
          timestamp: at,
          clientMessageId: body.idempotencyKey,
          ...(contentBlocks ? { contentBlocks } : {}),
        };
        list.push(message);
        state.messages.set(body.threadId, list);
      }
      if (state.dropResponseAfterSendOnce) {
        state.dropResponseAfterSendOnce = false;
        req.socket.destroy();
        return;
      }
      return json(res, 202, { status: 'queued', merged: false, userMessageId: message.id });
    }
    const cancel = path.match(/^\/api\/threads\/([^/]+)\/executions\/live\/([^/]+)\/cancel$/);
    if (req.method === 'POST' && cancel) {
      const body = await read(req);
      cancels.push({ threadId: cancel[1], executionId: cancel[2], body });
      const r = state.cancel(decodeURIComponent(cancel[1]!), decodeURIComponent(cancel[2]!), body);
      return json(res, r.status, r.body);
    }
    const proposalMatch = path.match(/^\/api\/proposals\/([^/]+)$/);
    if (req.method === 'GET' && proposalMatch) {
      const proposalId = decodeURIComponent(proposalMatch[1]!);
      proposalReads.push(proposalId);
      const snapshot = state.proposals?.get(proposalId);
      const statusOverride = state.proposalReadStatus?.(proposalId);
      if (state.onProposalRead) await state.onProposalRead(proposalId);
      if (statusOverride && statusOverride !== 200) return json(res, statusOverride, { error: 'Proposal read failed' });
      if (!snapshot) return json(res, 404, { error: 'Proposal not found' });
      return json(res, 200, { proposal: snapshot });
    }
    if (state.todoRoute) {
      const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await read(req);
      const answered = state.todoRoute({
        method: req.method ?? 'GET',
        path,
        query: url.searchParams,
        headers: req.headers,
        body,
      });
      if (answered) {
        todoCalls.push({
          method: req.method ?? 'GET',
          path,
          search: url.search,
          csrf: typeof req.headers['x-csrf-token'] === 'string' ? req.headers['x-csrf-token'] : undefined,
          origin: typeof req.headers.origin === 'string' ? req.headers.origin : undefined,
          ifNoneMatch: typeof req.headers['if-none-match'] === 'string' ? req.headers['if-none-match'] : undefined,
          ...(body !== undefined ? { body } : {}),
        });
        if (answered.status === 204 || answered.status === 304) {
          res.writeHead(answered.status, answered.headers ?? {});
          res.end();
          return;
        }
        const payload = Buffer.from(JSON.stringify(answered.body ?? {}), 'utf8');
        res.writeHead(answered.status, {
          'content-type': 'application/json; charset=utf-8',
          'content-length': String(payload.length),
          ...(answered.headers ?? {}),
        });
        res.end(payload);
        return;
      }
    }
    json(res, 404, { error: 'not found' });
  });

  const heartbeat = { ...(state.pingIntervalMs !== undefined && { pingInterval: state.pingIntervalMs }), ...(state.pingTimeoutMs !== undefined && { pingTimeout: state.pingTimeoutMs }) };
  const io = new SocketServer(server, { transports: ['websocket'], ...heartbeat });
  let connections = 0;
  io.on('connection', (socket) => {
    connections++;
    const token = /cat_cafe_session=([^;]+)/.exec(socket.handshake.headers.cookie ?? '')?.[1];
    if (!token || !valid.has(token)) socket.data.anonymous = true;
    socket.on('join_room', (room: string, ack?: (r: unknown) => void) => {
      void socket.join(room);
      ack?.({ ok: true, room });
    });
    socket.on('leave_room', (room: string) => void socket.leave(room));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    io,
    state,
    posts,
    createdThreads,
    cancels,
    labelWrites,
    threadPatches,
    readAcks,
    threadReads,
    labelReads,
    executionReads: () => executionReads,
    labelRequests: () => labelRequests,
    draftWrites,
    messageReads,
    messagesInFlightMax: () => messagesInFlightMax,
    resetMessagesInFlightMax: () => void (messagesInFlightMax = messagesInFlight),
    conciergeWrites,
    constellationReads,
    ownerTimesReads,
    snoozes,
    dismissals,
    verdicts,
    previews,
    receipts,
    proposalReads,
    mediaReads,
    workCommands,
    reviewPrepares,
    humanTerminals,
    todoCalls,
    connections: () => connections,
    async silenceHeartbeats() {
      // engine.io 6.6: the next ping is armed when the pong comes back; wait for none in flight, then disarm it.
      for (const client of Object.values((io.engine as any).clients) as any[]) {
        while (client.pingTimeoutTimer !== null) await new Promise((r) => setTimeout(r, 5));
        clearTimeout(client.pingIntervalTimer);
      }
    },
    restart() {
      generation++;
      valid.clear();
      io.disconnectSockets(true);
    },
    async roomSize(room) {
      return (await io.in(room).fetchSockets()).filter((s) => !s.data.anonymous).length;
    },
    async close() {
      io.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
