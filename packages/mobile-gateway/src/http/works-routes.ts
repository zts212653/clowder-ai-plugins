import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isMediaPath, mediaSrc, WORK_REF, workMediaKindOf } from '../model/images.js';
import { avatarUrl } from '../model/present.js';
import type { CatRef, WorkAnnotation, WorkDetail, WorkMediaKind, WorksFilter, WorkSummary } from '../model/protocol.js';
import type { DeviceRecord } from '../pairing/devices.js';
import type { GatewayStore } from '../state/store.js';
import { query, UpstreamError } from '../upstream/http.js';
import { HttpError, readJson, sendJson, str, upstreamFailure } from './io.js';
import type { RouteServices } from './routes.js';

const WORKS_FILTERS: ReadonlySet<string> = new Set(['recent', 'placed', 'html', 'image', 'video']);
const ALLOWED_RANGE = /^bytes=\d*-\d*(?:,\s*\d*-\d*)*$/;
const MAX_REVISION = 1_000_000;
const MAX_SEARCH_PAGES = 5;
const MAX_KNOWN_WORKS = 500;
const MAX_QUOTE_LEN = 1000;
const MAX_CONTEXT_LEN = 64;
const MAX_ANNOTATION_BODY = 4000;
const GONE_STATUS = new Set([403, 404, 410]);

export interface UpstreamWorkArtifact {
  readonly id?: string;
  readonly artifactRef?: string;
  readonly type?: string;
  readonly name?: string;
  readonly mime?: string;
  readonly catId?: string | null;
  readonly createdAt?: number;
  readonly catalogueTime?: number;
  readonly sourceMessageId?: string | null;
  readonly threadId?: string;
  readonly threadTitle?: string;
  readonly work?: {
    readonly contentRef?: string;
    readonly ownerRevision?: number;
    readonly currentOwnerRevision?: number;
    readonly versionCreatedAt?: number;
    readonly creatorCatId?: string | null;
    readonly committerCatId?: string | null;
    readonly presentation?: {
      readonly type?: string;
      readonly name?: string;
      readonly mime?: string;
    };
  };
}

interface UpstreamWorksPage {
  readonly artifacts?: readonly UpstreamWorkArtifact[];
  readonly nextCursor?: string;
  readonly complete?: boolean;
}

interface UpstreamPublicationDescribe {
  readonly asset?: {
    readonly contentRef?: string;
    readonly ownerRevision?: number;
    readonly mediaType?: string;
    readonly sourcePublication?: {
      readonly label?: string;
      readonly title?: string;
      readonly createdAt?: number;
    };
  };
  readonly currentOwnerRevision?: number;
  readonly origin?: {
    readonly threadId?: string;
    readonly threadTitle?: string;
    readonly title?: string;
    readonly label?: string;
    readonly catId?: string | null;
    readonly committerCatId?: string | null;
    readonly creatorCatId?: string | null;
    readonly updatedAt?: number;
    readonly createdAt?: number;
  };
}

interface UpstreamWorkCommandActor {
  readonly kind?: string;
  readonly actorId?: string;
}

interface UpstreamWorkCommandRead {
  readonly reference?: {
    readonly contentRef?: string;
    readonly ownerRevision?: number;
  };
  readonly currentOwnerRevision?: number;
  readonly description?: {
    readonly mediaType?: string;
    readonly publicationScope?: {
      readonly kind?: string;
      readonly threadId?: string;
      readonly createdBy?: UpstreamWorkCommandActor;
    };
  };
  readonly version?: {
    readonly title?: string;
    readonly createdAt?: number;
  };
  readonly revision?: {
    readonly committedBy?: UpstreamWorkCommandActor;
    readonly createdAt?: number;
  };
}

interface UpstreamWorkCommandReadBody {
  readonly reference?: {
    readonly contentRef?: string;
    readonly ownerRevision?: number;
  };
  readonly mediaType?: string;
  readonly html?: string;
}

interface UpstreamCoverView {
  readonly state?: string;
  readonly image?: { readonly url?: string };
}

interface UpstreamReviewAnnotation {
  readonly id?: string;
  readonly operationId?: string;
  readonly body?: string;
  readonly state?: string;
  readonly createdAt?: string | number;
  readonly author?: { readonly kind?: string; readonly actorId?: string };
  readonly anchor?: {
    readonly kind?: string;
    readonly quote?: string;
    readonly prefix?: string;
    readonly suffix?: string;
    readonly ownerRevision?: number;
  };
}

interface UpstreamContentReview {
  readonly reviewId?: string;
  readonly revision?: number;
  readonly annotations?: readonly UpstreamReviewAnnotation[];
}

interface UpstreamContentReviewView {
  readonly review?: UpstreamContentReview;
}

interface KnownWorkHint {
  readonly threadId?: string;
  readonly kind?: WorkMediaKind;
  readonly currentOwnerRevision?: number;
}

function catRefOf(store: GatewayStore, catId: string | null | undefined): CatRef | null {
  if (!catId || typeof catId !== 'string') return null;
  const known = store.cats.get(catId);
  return {
    id: catId,
    name: known?.name ?? catId,
    model: known?.model ?? null,
    avatarUrl: avatarUrl(catId),
  };
}

function parseContentRef(raw: string): string {
  const ref = raw.trim();
  if (!WORK_REF.test(ref)) throw new HttpError(400, 'bad_request', 'contentRef must be work:<64-hex>');
  return ref;
}

function parseRevision(raw: string | number | null | undefined, required: true): number;
function parseRevision(raw: string | number | null | undefined, required: false): number | undefined;
function parseRevision(raw: string | number | null | undefined, required: boolean): number | undefined {
  if (raw === undefined || raw === null || raw === '') {
    if (required) throw new HttpError(400, 'bad_request', 'revision must be a positive integer');
    return undefined;
  }
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isSafeInteger(n) || n < 1 || n > MAX_REVISION) {
    throw new HttpError(400, 'bad_request', 'revision must be a positive integer');
  }
  return n;
}

function parseKindParam(raw: string | null | undefined): WorkMediaKind | undefined {
  if (raw === 'html' || raw === 'image' || raw === 'video') return raw;
  return undefined;
}

function collapseText(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function parseEpochMs(raw: string | number | undefined): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function isAllowedWorkMime(contentType: string | undefined): string | null {
  if (!contentType) return null;
  const mime = contentType.split(';')[0]!.trim().toLowerCase();
  if (
    mime === 'text/html' ||
    mime === 'text/plain' ||
    mime === 'application/pdf' ||
    mime.startsWith('image/') ||
    mime.startsWith('video/') ||
    mime.startsWith('audio/')
  ) {
    return contentType;
  }
  return null;
}

function extractUpstreamErrorCode(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const rec = body as { error?: unknown; code?: unknown };
  if (typeof rec.code === 'string' && rec.code) return rec.code;
  if (typeof rec.error === 'string' && rec.error) return rec.error;
  if (rec.error && typeof rec.error === 'object') {
    const nested = (rec.error as { code?: unknown }).code;
    if (typeof nested === 'string' && nested) return nested;
  }
  return undefined;
}

function isInvalidMediaError(status: number, body: unknown): boolean {
  if (status !== 400 && status !== 415) return false;
  const code = extractUpstreamErrorCode(body);
  return code === 'invalid_media' || code === 'unsupported_media_type' || code === 'unsupported_content';
}

export function workContentUrl(
  contentRef: string,
  revision: number,
  opts?: { readonly threadId?: string | null; readonly kind?: WorkMediaKind },
): string {
  return `/v1/works/${encodeURIComponent(contentRef)}/content${query({
    revision,
    ...(opts?.threadId ? { threadId: opts.threadId } : {}),
    ...(opts?.kind ? { kind: opts.kind } : {}),
  })}`;
}

async function resolveVideoCoverSrc(s: RouteServices, contentRef: string, ownerRevision: number): Promise<string | undefined> {
  try {
    const cover = await s.upstream.json<UpstreamCoverView>(
      'GET',
      `/api/works/cover${query({ contentRef, ownerRevision })}`,
    );
    const url = cover?.state === 'image' ? cover.image?.url : undefined;
    return typeof url === 'string' && isMediaPath(url) ? mediaSrc(url) : undefined;
  } catch {
    return undefined;
  }
}

export async function projectWorkArtifacts(
  s: RouteServices,
  artifacts: readonly UpstreamWorkArtifact[],
  fallbackThread?: { readonly id: string; readonly title: string },
): Promise<WorkSummary[]> {
  const byRef = new Map<string, { summary: WorkSummary; needsVideoCover: boolean }>();

  for (const item of artifacts) {
    const ref = item.work?.contentRef;
    const rev = item.work?.ownerRevision;
    if (typeof ref !== 'string' || !WORK_REF.test(ref) || !Number.isSafeInteger(rev) || (rev as number) < 1) {
      continue;
    }
    const presentation = item.work?.presentation;
    const mime = presentation?.mime ?? item.mime;
    const rawType = presentation?.type ?? item.type;
    // Skip non-mobile work types (e.g. PRs, plain code diffs, audio) when projecting Screen 7 works.
    const kind = workMediaKindOf(mime, rawType);
    if (
      rawType &&
      rawType !== 'widget' &&
      rawType !== 'image' &&
      rawType !== 'video' &&
      !mime?.startsWith('text/html') &&
      !mime?.startsWith('image/') &&
      !mime?.startsWith('video/')
    ) {
      continue;
    }

    const currentRev = Math.max(rev as number, Number.isSafeInteger(item.work?.currentOwnerRevision) ? (item.work!.currentOwnerRevision as number) : 0);
    const title = (presentation?.name ?? item.name ?? '').trim() || '未命名作品';
    const threadId = item.threadId ?? fallbackThread?.id ?? '';
    const threadTitle =
      item.threadTitle ??
      s.store.threads.get(threadId)?.title ??
      fallbackThread?.title ??
      '未命名对话';
    const catId = item.work?.committerCatId ?? item.work?.creatorCatId ?? item.catId ?? null;
    const updatedAt = item.work?.versionCreatedAt ?? item.catalogueTime ?? item.createdAt ?? 0;
    const coverSrc =
      kind === 'image'
        ? mediaSrc(`/api/content-publications/${encodeURIComponent(ref)}/media/${rev}`)
        : undefined;

    const candidate: WorkSummary = {
      contentRef: ref,
      ownerRevision: rev as number,
      currentOwnerRevision: currentRev,
      title,
      kind,
      ...(mime ? { mime } : {}),
      threadId,
      threadTitle,
      cat: catRefOf(s.store, catId),
      updatedAt,
      ...(coverSrc ? { coverSrc } : {}),
      ...(item.sourceMessageId ? { sourceMessageId: item.sourceMessageId } : {}),
    };

    const existing = byRef.get(ref);
    if (
      !existing ||
      candidate.ownerRevision > existing.summary.ownerRevision ||
      (candidate.ownerRevision === existing.summary.ownerRevision && candidate.updatedAt > existing.summary.updatedAt)
    ) {
      byRef.set(ref, { summary: candidate, needsVideoCover: kind === 'video' });
    }
  }

  const list = [...byRef.values()];
  // Resolve video covers with bounded concurrency (max 4 at once).
  const videoEntries = list.filter((entry) => entry.needsVideoCover);
  const workerCount = Math.min(4, videoEntries.length);
  let cursor = 0;
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < videoEntries.length) {
        const entry = videoEntries[cursor++]!;
        const coverSrc = await resolveVideoCoverSrc(s, entry.summary.contentRef, entry.summary.ownerRevision);
        if (coverSrc) {
          entry.summary = { ...entry.summary, coverSrc };
        }
      }
    }),
  );

  return list.map((entry) => entry.summary).sort((a, b) => b.updatedAt - a.updatedAt);
}

function mapAnnotations(
  store: GatewayStore,
  raw: readonly UpstreamReviewAnnotation[] | undefined,
): WorkAnnotation[] {
  if (!Array.isArray(raw)) return [];
  const out: WorkAnnotation[] = [];
  for (const item of raw) {
    const id = typeof item.id === 'string' && item.id ? item.id : undefined;
    const body = typeof item.body === 'string' ? item.body : '';
    if (!id || !body) continue;
    const quote = typeof item.anchor?.quote === 'string' ? item.anchor.quote : '';
    const prefix = typeof item.anchor?.prefix === 'string' && item.anchor.prefix ? item.anchor.prefix : undefined;
    const suffix = typeof item.anchor?.suffix === 'string' && item.anchor.suffix ? item.anchor.suffix : undefined;
    const ownerRevision = Number.isSafeInteger(item.anchor?.ownerRevision) ? (item.anchor!.ownerRevision as number) : 1;
    const authorKind: 'human' | 'cat' = item.author?.kind === 'cat' ? 'cat' : 'human';
    const actorId = item.author?.actorId ?? '';
    const authorName = authorKind === 'cat' ? (store.cats.get(actorId)?.name ?? (actorId || '猫猫')) : '我';
    out.push({
      id,
      index: out.length + 1,
      body,
      quote,
      ...(prefix ? { prefix } : {}),
      ...(suffix ? { suffix } : {}),
      ownerRevision,
      authorName,
      authorKind,
      createdAt: parseEpochMs(item.createdAt),
      resolved: item.state === 'resolved',
    });
  }
  return out;
}

function matchesWorkQuery(work: WorkSummary, needle: string): boolean {
  const kindLabel = work.kind === 'html' ? '网页' : work.kind === 'video' ? '视频' : '图片';
  const hay = `${work.title}\n${work.threadTitle}\n${work.cat?.name ?? ''}\n${kindLabel}`.toLowerCase();
  return hay.includes(needle);
}

function matchesSubmittedAnnotation(
  persisted: UpstreamReviewAnnotation,
  expected: {
    readonly isHtml: boolean;
    readonly revision: number;
    readonly body: string;
    readonly quote: string;
    readonly prefix: string;
    readonly suffix: string;
  },
): boolean {
  const persistedBody = typeof persisted.body === 'string' ? persisted.body.trim() : '';
  if (persistedBody !== expected.body) return false;
  const persistedQuote = typeof persisted.anchor?.quote === 'string' ? collapseText(persisted.anchor.quote) : '';
  if (persistedQuote !== expected.quote) return false;
  if (!expected.isHtml) return true;
  const persistedRev = persisted.anchor?.ownerRevision;
  if (persistedRev !== undefined && persistedRev !== expected.revision) return false;
  const persistedPrefix = typeof persisted.anchor?.prefix === 'string' ? collapseText(persisted.anchor.prefix) : '';
  const persistedSuffix = typeof persisted.anchor?.suffix === 'string' ? collapseText(persisted.anchor.suffix) : '';
  return persistedPrefix === expected.prefix && persistedSuffix === expected.suffix;
}

export function createWorksRoutes(
  s: RouteServices,
  deps: { readonly requireNotRevoked: (device: DeviceRecord) => void },
) {
  const knownWorks = new Map<string, KnownWorkHint>();

  function rememberWork(contentRef: string, hint: KnownWorkHint): void {
    const prev = knownWorks.get(contentRef);
    const merged: KnownWorkHint = {
      threadId: hint.threadId ?? prev?.threadId,
      kind: hint.kind ?? prev?.kind,
      currentOwnerRevision: Math.max(hint.currentOwnerRevision ?? 0, prev?.currentOwnerRevision ?? 0) || undefined,
    };
    knownWorks.delete(contentRef);
    knownWorks.set(contentRef, merged);
    if (knownWorks.size > MAX_KNOWN_WORKS) {
      const oldest = knownWorks.keys().next().value;
      if (oldest) knownWorks.delete(oldest);
    }
  }

  function hostQueryForFilter(filter: WorksFilter, cursor?: string): string {
    const type = filter === 'html' ? 'widget' : filter === 'image' ? 'image' : filter === 'video' ? 'video' : 'all';
    return query({
      view: 'works',
      read: 'pages',
      type,
      ...(filter === 'placed' ? { surface: 'home' } : {}),
      ...(cursor ? { cursor } : {}),
    });
  }

  async function locateWorkHintViaArtifacts(contentRef: string, type: 'widget' | 'all' = 'widget'): Promise<KnownWorkHint | null> {
    let cursor: string | undefined;
    for (let pageIdx = 0; pageIdx < MAX_SEARCH_PAGES; pageIdx++) {
      let page: UpstreamWorksPage;
      try {
        page = await s.upstream.json<UpstreamWorksPage>(
          'GET',
          `/api/artifacts${query({ view: 'works', read: 'pages', type, ...(cursor ? { cursor } : {}) })}`,
        );
      } catch {
        return null;
      }
      for (const item of page.artifacts ?? []) {
        const ref = item.work?.contentRef;
        if (!ref || !WORK_REF.test(ref)) continue;
        const presentation = item.work?.presentation;
        const hint: KnownWorkHint = {
          ...(item.threadId ? { threadId: item.threadId } : {}),
          kind: workMediaKindOf(presentation?.mime ?? item.mime, presentation?.type ?? item.type),
          ...(Number.isSafeInteger(item.work?.currentOwnerRevision) ? { currentOwnerRevision: item.work!.currentOwnerRevision } : {}),
        };
        rememberWork(ref, hint);
        if (ref === contentRef) return knownWorks.get(contentRef) ?? hint;
      }
      cursor = typeof page.nextCursor === 'string' && page.nextCursor ? page.nextCursor : undefined;
      if (!cursor || page.complete) break;
    }
    return knownWorks.get(contentRef) ?? null;
  }

  async function readHtmlWorkViaCommand(
    contentRef: string,
    threadId: string,
    requestedRev?: number,
  ): Promise<{ detail: WorkDetail; ownerThreadId: string }> {
    const readOnce = async (rev: number): Promise<UpstreamWorkCommandRead> => {
      try {
        return await s.upstream.json<UpstreamWorkCommandRead>('POST', '/api/works/command', {
          threadId,
          command: { action: 'read', reference: { contentRef, ownerRevision: rev } },
        });
      } catch (error) {
        if (error instanceof UpstreamError && GONE_STATUS.has(error.status)) {
          throw new HttpError(404, 'work_not_found', 'No such work');
        }
        throw upstreamFailure(error);
      }
    };

    const known = knownWorks.get(contentRef);
    let rev = requestedRev ?? known?.currentOwnerRevision ?? 1;
    let info = await readOnce(rev);
    if (info.reference?.contentRef !== contentRef || info.reference?.ownerRevision !== rev) {
      throw new HttpError(502, 'upstream_error', 'Cat Café returned a different work version');
    }
    const latest = Math.max(rev, Number.isSafeInteger(info.currentOwnerRevision) ? (info.currentOwnerRevision as number) : rev);
    if (requestedRev === undefined && latest > rev) {
      rev = latest;
      info = await readOnce(rev);
      if (info.reference?.contentRef !== contentRef || info.reference?.ownerRevision !== rev) {
        throw new HttpError(502, 'upstream_error', 'Cat Café returned a different work version');
      }
    }

    const mime = info.description?.mediaType ?? 'text/html';
    const kind: WorkMediaKind = workMediaKindOf(mime);
    const scope = info.description?.publicationScope;
    const ownerThreadId =
      scope?.kind === 'work' && typeof scope.threadId === 'string' && scope.threadId.trim()
        ? scope.threadId.trim()
        : threadId;
    const threadTitle = s.store.threads.get(ownerThreadId)?.title ?? s.store.threads.get(threadId)?.title ?? null;
    const title = info.version?.title?.trim() || '作品';
    const committedBy = info.revision?.committedBy;
    const createdBy = scope?.createdBy;
    const catId =
      (committedBy?.kind === 'cat' ? committedBy.actorId : null) ??
      (createdBy?.kind === 'cat' ? createdBy.actorId : null) ??
      null;
    const currentOwnerRevision = Math.max(rev, Number.isSafeInteger(info.currentOwnerRevision) ? (info.currentOwnerRevision as number) : rev);
    const revisions = Array.from({ length: currentOwnerRevision }, (_, i) => i + 1);
    const updatedAt = info.revision?.createdAt ?? info.version?.createdAt ?? null;
    const coverSrc =
      kind === 'image'
        ? mediaSrc(`/api/content-publications/${encodeURIComponent(contentRef)}/media/${rev}`)
        : kind === 'video'
          ? await resolveVideoCoverSrc(s, contentRef, rev)
          : undefined;

    rememberWork(contentRef, { threadId: ownerThreadId, kind, currentOwnerRevision });

    return {
      ownerThreadId,
      detail: {
        contentRef,
        title,
        kind,
        mime,
        ownerRevision: rev,
        currentOwnerRevision,
        revisions,
        threadId: ownerThreadId,
        threadTitle,
        cat: catRefOf(s.store, catId),
        ...(coverSrc ? { coverSrc } : {}),
        contentUrl: workContentUrl(contentRef, rev, { threadId: ownerThreadId, kind }),
        updatedAt,
      },
    };
  }

  /** `GET /v1/works?filter=recent|placed|html|image|video&cursor=&q=` */
  async function listWorks(url: URL, res: ServerResponse): Promise<void> {
    const rawFilter = url.searchParams.get('filter') ?? 'recent';
    if (!WORKS_FILTERS.has(rawFilter)) {
      throw new HttpError(400, 'bad_request', 'filter must be recent, placed, html, image, or video');
    }
    const filter = rawFilter as WorksFilter;
    const initialCursor = url.searchParams.get('cursor') || undefined;
    const rawQ = url.searchParams.get('q')?.trim() ?? '';
    const needle = rawQ.toLowerCase();

    const collected: UpstreamWorkArtifact[] = [];
    let nextCursor: string | undefined = initialCursor;
    let complete = true;
    const maxPages = needle ? MAX_SEARCH_PAGES : 1;

    for (let pageIdx = 0; pageIdx < maxPages; pageIdx++) {
      let page: UpstreamWorksPage;
      try {
        page = await s.upstream.json<UpstreamWorksPage>('GET', `/api/artifacts${hostQueryForFilter(filter, nextCursor)}`);
      } catch (error) {
        throw upstreamFailure(error);
      }
      if (Array.isArray(page.artifacts)) collected.push(...page.artifacts);
      nextCursor = typeof page.nextCursor === 'string' && page.nextCursor ? page.nextCursor : undefined;
      complete = Boolean(page.complete ?? !nextCursor);
      if (!nextCursor || complete) break;
    }

    let works = await projectWorkArtifacts(s, collected);
    for (const work of works) {
      rememberWork(work.contentRef, {
        ...(work.threadId ? { threadId: work.threadId } : {}),
        kind: work.kind,
        currentOwnerRevision: work.currentOwnerRevision,
      });
    }
    if (needle) {
      works = works.filter((work) => matchesWorkQuery(work, needle));
    }
    sendJson(res, 200, {
      works,
      ...(nextCursor ? { nextCursor } : {}),
      complete: !nextCursor && complete,
    });
  }

  /** `GET /v1/works/:contentRef?revision=&threadId=&kind=` */
  async function workDetail(rawRef: string, url: URL, res: ServerResponse): Promise<void> {
    const contentRef = parseContentRef(rawRef);
    const requestedRev = parseRevision(url.searchParams.get('revision'), false);
    const queryThreadId = url.searchParams.get('threadId')?.trim() || undefined;
    const queryKind = parseKindParam(url.searchParams.get('kind')?.trim());
    const cached = knownWorks.get(contentRef);
    const knownThreadId = queryThreadId ?? cached?.threadId;
    const knownKind = queryKind ?? cached?.kind;

    // HTML works live on `/api/works/command` (`read`), never on `/api/content-publications/*`.
    if (knownKind === 'html') {
      const threadId = knownThreadId ?? (await locateWorkHintViaArtifacts(contentRef, 'widget'))?.threadId;
      if (!threadId) {
        throw new HttpError(400, 'bad_request', 'threadId is required to read an HTML work');
      }
      const { detail } = await readHtmlWorkViaCommand(contentRef, threadId, requestedRev);
      sendJson(res, 200, { work: detail });
      return;
    }

    let described: UpstreamPublicationDescribe;
    try {
      described = await s.upstream.json<UpstreamPublicationDescribe>(
        'GET',
        `/api/content-publications/${encodeURIComponent(contentRef)}${query({ ownerRevision: requestedRev })}`,
      );
    } catch (error) {
      if (error instanceof UpstreamError && isInvalidMediaError(error.status, error.body)) {
        const threadId = knownThreadId ?? (await locateWorkHintViaArtifacts(contentRef, 'widget'))?.threadId;
        if (threadId) {
          const { detail } = await readHtmlWorkViaCommand(contentRef, threadId, requestedRev);
          sendJson(res, 200, { work: detail });
          return;
        }
      }
      if (error instanceof UpstreamError && GONE_STATUS.has(error.status)) {
        throw new HttpError(404, 'work_not_found', 'No such work');
      }
      throw upstreamFailure(error);
    }

    const ownerRevision = described.asset?.ownerRevision ?? requestedRev ?? 1;
    const currentOwnerRevision = Math.max(ownerRevision, described.currentOwnerRevision ?? ownerRevision);
    const mime = described.asset?.mediaType ?? 'application/octet-stream';
    const kind: WorkMediaKind = workMediaKindOf(mime);
    const threadId = described.origin?.threadId ?? knownThreadId ?? null;
    const threadTitle =
      described.origin?.threadTitle ??
      (threadId ? s.store.threads.get(threadId)?.title ?? null : null);
    const title =
      described.origin?.title ??
      described.origin?.label ??
      described.asset?.sourcePublication?.title ??
      described.asset?.sourcePublication?.label ??
      '作品';
    const catId = described.origin?.committerCatId ?? described.origin?.creatorCatId ?? described.origin?.catId ?? null;
    const coverSrc =
      kind === 'image'
        ? mediaSrc(`/api/content-publications/${encodeURIComponent(contentRef)}/media/${ownerRevision}`)
        : kind === 'video'
          ? await resolveVideoCoverSrc(s, contentRef, ownerRevision)
          : undefined;
    const revisions = Array.from({ length: currentOwnerRevision }, (_, i) => i + 1);
    const updatedAt =
      described.origin?.updatedAt ??
      described.origin?.createdAt ??
      described.asset?.sourcePublication?.createdAt ??
      null;

    rememberWork(contentRef, { ...(threadId ? { threadId } : {}), kind, currentOwnerRevision });

    const detail: WorkDetail = {
      contentRef,
      title,
      kind,
      mime,
      ownerRevision,
      currentOwnerRevision,
      revisions,
      threadId,
      threadTitle,
      cat: catRefOf(s.store, catId),
      ...(coverSrc ? { coverSrc } : {}),
      contentUrl: workContentUrl(contentRef, ownerRevision, { threadId, kind }),
      updatedAt,
    };
    sendJson(res, 200, { work: detail });
  }

  async function serveHtmlWorkBody(contentRef: string, revision: number, threadId: string, res: ServerResponse): Promise<void> {
    let fixed: UpstreamWorkCommandReadBody;
    try {
      fixed = await s.upstream.json<UpstreamWorkCommandReadBody>('POST', '/api/works/command', {
        threadId,
        command: { action: 'read-body', reference: { contentRef, ownerRevision: revision } },
      });
    } catch (error) {
      if (error instanceof UpstreamError && GONE_STATUS.has(error.status)) {
        throw new HttpError(404, 'work_not_found', 'No such work version');
      }
      throw upstreamFailure(error);
    }
    if (
      fixed.reference?.contentRef !== contentRef ||
      fixed.reference?.ownerRevision !== revision ||
      typeof fixed.html !== 'string' ||
      (fixed.mediaType && fixed.mediaType !== 'text/html')
    ) {
      throw new HttpError(502, 'upstream_error', 'Cat Café returned invalid HTML work content');
    }
    const bytes = Buffer.from(fixed.html, 'utf8');
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'content-length': String(bytes.byteLength),
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
    });
    res.end(bytes);
  }

  /**
   * `GET /v1/works/:contentRef/content?revision=&threadId=&kind=`:
   * - HTML works read fixed-revision source via `POST /api/works/command` (`read-body`), matching desktop.
   * - Image/video works stream bytes directly from `/api/content-publications/.../media/...` with `Range` / `206`.
   */
  async function workContent(rawRef: string, url: URL, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const contentRef = parseContentRef(rawRef);
    const revision = parseRevision(url.searchParams.get('revision'), true);
    const queryThreadId = url.searchParams.get('threadId')?.trim() || undefined;
    const queryKind = parseKindParam(url.searchParams.get('kind')?.trim());
    const cached = knownWorks.get(contentRef);
    const knownThreadId = queryThreadId ?? cached?.threadId;
    const knownKind = queryKind ?? cached?.kind;

    if (knownKind === 'html') {
      const threadId = knownThreadId ?? (await locateWorkHintViaArtifacts(contentRef, 'widget'))?.threadId;
      if (!threadId) {
        throw new HttpError(400, 'bad_request', 'threadId is required to read HTML work content');
      }
      await serveHtmlWorkBody(contentRef, revision, threadId, res);
      return;
    }

    const rawRange = typeof req.headers.range === 'string' ? req.headers.range.trim() : undefined;
    if (rawRange && !ALLOWED_RANGE.test(rawRange)) {
      throw new HttpError(400, 'bad_request', 'Invalid Range header');
    }

    const abort = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) abort.abort();
    };
    res.on('close', onClose);

    const upstreamPath = `/api/content-publications/${encodeURIComponent(contentRef)}/media/${revision}`;
    let opened;
    try {
      opened = await s.upstream.openStream(upstreamPath, {
        headers: {
          accept: '*/*',
          ...(rawRange ? { range: rawRange } : {}),
        },
        signal: abort.signal,
      });
    } catch (error) {
      res.off('close', onClose);
      throw upstreamFailure(error, false);
    }

    const { status, headers, stream, close } = opened;
    if (status === 400 || status === 415) {
      close();
      res.off('close', onClose);
      const threadId = knownThreadId ?? (await locateWorkHintViaArtifacts(contentRef, 'widget'))?.threadId;
      if (threadId) {
        rememberWork(contentRef, { threadId, kind: 'html' });
        await serveHtmlWorkBody(contentRef, revision, threadId, res);
        return;
      }
      throw new HttpError(502, 'upstream_error', `Cat Café answered ${status}`);
    }
    if (GONE_STATUS.has(status)) {
      close();
      res.off('close', onClose);
      throw new HttpError(404, 'work_not_found', 'No such work version');
    }
    if (status === 416) {
      close();
      res.off('close', onClose);
      res.writeHead(416, {
        ...(headers['content-range'] ? { 'content-range': String(headers['content-range']) } : {}),
        'cache-control': 'private, no-store',
      });
      res.end();
      return;
    }
    if (status !== 200 && status !== 206) {
      close();
      res.off('close', onClose);
      throw new HttpError(502, 'upstream_error', `Cat Café answered ${status}`);
    }

    const contentType = isAllowedWorkMime(typeof headers['content-type'] === 'string' ? headers['content-type'] : undefined);
    if (!contentType) {
      close();
      res.off('close', onClose);
      throw new HttpError(415, 'unsupported_media_type', 'Unsupported work content type');
    }

    const outHeaders: Record<string, string> = {
      'content-type': contentType,
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
      'accept-ranges': typeof headers['accept-ranges'] === 'string' ? headers['accept-ranges'] : 'bytes',
    };
    if (typeof headers['content-length'] === 'string') outHeaders['content-length'] = headers['content-length'];
    if (status === 206 && typeof headers['content-range'] === 'string') outHeaders['content-range'] = headers['content-range'];

    res.writeHead(status, outHeaders);
    await new Promise<void>((resolve) => {
      const done = () => {
        res.off('close', onClose);
        resolve();
      };
      stream.on('error', () => {
        if (!res.writableEnded) res.destroy();
        done();
      });
      res.on('close', () => {
        close();
        done();
      });
      res.on('finish', done);
      stream.pipe(res);
    });
  }

  async function resolveWorkOrigin(contentRef: string, revision: number): Promise<{ threadId: string | null; kind: WorkMediaKind }> {
    const cached = knownWorks.get(contentRef);
    if (cached?.threadId && cached.kind) {
      return { threadId: cached.threadId, kind: cached.kind };
    }
    try {
      const described = await s.upstream.json<UpstreamPublicationDescribe>(
        'GET',
        `/api/content-publications/${encodeURIComponent(contentRef)}${query({ ownerRevision: revision })}`,
      );
      const result = {
        threadId: described.origin?.threadId ?? cached?.threadId ?? null,
        kind: workMediaKindOf(described.asset?.mediaType),
      };
      rememberWork(contentRef, { ...(result.threadId ? { threadId: result.threadId } : {}), kind: result.kind });
      return result;
    } catch (error) {
      if (error instanceof UpstreamError && isInvalidMediaError(error.status, error.body)) {
        const hint = await locateWorkHintViaArtifacts(contentRef, 'widget');
        if (hint?.threadId) {
          return { threadId: hint.threadId, kind: hint.kind ?? 'html' };
        }
      }
      throw error;
    }
  }

  /**
   * `GET /v1/works/:contentRef/annotations?revision=&threadId=&kind=`: strictly read-only.
   * Opening a work never creates a review ledger on the host.
   */
  async function getAnnotations(rawRef: string, url: URL, res: ServerResponse): Promise<void> {
    const contentRef = parseContentRef(rawRef);
    const revision = parseRevision(url.searchParams.get('revision'), true);
    let threadId = url.searchParams.get('threadId')?.trim() || null;
    let kindParam = parseKindParam(url.searchParams.get('kind')?.trim());
    if (threadId || kindParam) {
      rememberWork(contentRef, { ...(threadId ? { threadId } : {}), ...(kindParam ? { kind: kindParam } : {}) });
    }
    if (!threadId || !kindParam) {
      try {
        const origin = await resolveWorkOrigin(contentRef, revision);
        if (!threadId) threadId = origin.threadId;
        if (!kindParam) kindParam = origin.kind;
      } catch (error) {
        if (error instanceof UpstreamError && GONE_STATUS.has(error.status)) {
          throw new HttpError(404, 'work_not_found', 'No such work');
        }
        throw upstreamFailure(error);
      }
    }

    try {
      if (kindParam === 'html' && threadId) {
        const answer = await s.upstream.json<{ view?: UpstreamContentReviewView | null; author?: { catId?: string } | null }>(
          'POST',
          '/api/content-reviews/html-work',
          { contentRef, ownerRevision: revision, threadId },
        );
        const review = answer.view?.review;
        sendJson(res, 200, {
          reviewId: review?.reviewId ?? null,
          revision: review?.revision ?? null,
          authorCatId: answer.author?.catId ?? null,
          annotations: mapAnnotations(s.store, review?.annotations),
        });
        return;
      }
      const resolved = await s.upstream.json<{ contexts?: ReadonlyArray<{ reviewId?: string }> }>(
        'POST',
        '/api/content-reviews/resolve',
        { contentRef, ownerRevision: revision },
      );
      const firstId = resolved.contexts?.find((c) => typeof c.reviewId === 'string' && c.reviewId)?.reviewId;
      if (!firstId) {
        sendJson(res, 200, { reviewId: null, revision: null, authorCatId: null, annotations: [] });
        return;
      }
      const view = await s.upstream.json<UpstreamContentReviewView>('GET', `/api/content-reviews/${encodeURIComponent(firstId)}`);
      sendJson(res, 200, {
        reviewId: view.review?.reviewId ?? firstId,
        revision: view.review?.revision ?? null,
        authorCatId: null,
        annotations: mapAnnotations(s.store, view.review?.annotations),
      });
    } catch (error) {
      if (error instanceof UpstreamError && GONE_STATUS.has(error.status)) {
        throw new HttpError(404, 'work_not_found', 'No such work');
      }
      throw upstreamFailure(error);
    }
  }

  /**
   * Checks whether `operationId` already landed on `review` (either by finding the persisted annotation
   * or inspecting the host's operation receipt). Recognizes identical retries as idempotent replays and
   * rejects reused `operationId`s whose payload changed.
   */
  async function inspectExistingOperation(
    review: UpstreamContentReview | undefined,
    reviewId: string,
    operationId: string,
    expected: {
      readonly isHtml: boolean;
      readonly revision: number;
      readonly body: string;
      readonly quote: string;
      readonly prefix: string;
      readonly suffix: string;
    },
  ): Promise<
    | { readonly kind: 'none' }
    | { readonly kind: 'reused' }
    | {
        readonly kind: 'replayed';
        readonly reviewId: string;
        readonly revision: number;
        readonly annotation: WorkAnnotation;
        readonly annotations: WorkAnnotation[];
      }
  > {
    const rawAnnotations = review?.annotations ?? [];
    const idx = rawAnnotations.findIndex((ann) => ann.operationId === operationId);
    if (idx >= 0) {
      const persisted = rawAnnotations[idx]!;
      if (!matchesSubmittedAnnotation(persisted, expected)) {
        return { kind: 'reused' };
      }
      const mapped = mapAnnotations(s.store, rawAnnotations);
      const matched = mapped.find((a) => a.id === persisted.id) ?? mapped[idx] ?? mapped[mapped.length - 1]!;
      return {
        kind: 'replayed',
        reviewId: review?.reviewId ?? reviewId,
        revision: review?.revision ?? 1,
        annotation: matched,
        annotations: mapped,
      };
    }

    // No annotation carries this operationId; check if the host already recorded a receipt for another action.
    try {
      const receiptAnswer = await s.upstream.json<{ receipt?: unknown }>(
        'GET',
        `/api/content-reviews/${encodeURIComponent(reviewId)}/operations/${encodeURIComponent(operationId)}`,
      );
      if (receiptAnswer?.receipt && typeof receiptAnswer.receipt === 'object') {
        return { kind: 'reused' };
      }
    } catch {
      // Optional receipt endpoint unavailable on older hosts; proceed with normal POST.
    }
    return { kind: 'none' };
  }

  /**
   * `POST /v1/works/:contentRef/annotations`: saves an inline selection annotation onto the host's
   * `/api/content-reviews` ledger (preparing on first write only; recovering identical retries after lost
   * responses; rejecting modified payloads that reuse an old `operationId`; retrying once on genuine
   * `revision_conflict`).
   */
  async function createAnnotation(rawRef: string, device: DeviceRecord, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const contentRef = parseContentRef(rawRef);
    const body = await readJson(req);
    const revision = parseRevision(body.revision as number | string | undefined, true);
    const noteBody = str(body.body, MAX_ANNOTATION_BODY)?.trim();
    if (!noteBody) throw new HttpError(400, 'bad_request', 'body must be 1 to 4000 non-blank characters');
    const rawQuote = typeof body.quote === 'string' ? collapseText(body.quote) : '';
    if (!rawQuote || rawQuote.length > MAX_QUOTE_LEN) {
      throw new HttpError(400, 'bad_request', `quote must be 1 to ${MAX_QUOTE_LEN} characters after whitespace collapse`);
    }
    const prefix = typeof body.prefix === 'string' ? collapseText(body.prefix).slice(-MAX_CONTEXT_LEN) : '';
    const suffix = typeof body.suffix === 'string' ? collapseText(body.suffix).slice(0, MAX_CONTEXT_LEN) : '';
    const operationId = str(body.operationId, 128) ?? randomUUID();
    let threadId = str(body.threadId, 128) ?? null;
    let kind: WorkMediaKind | undefined = parseKindParam(typeof body.kind === 'string' ? body.kind : undefined);

    if (threadId || kind) {
      rememberWork(contentRef, { ...(threadId ? { threadId } : {}), ...(kind ? { kind } : {}) });
    }

    deps.requireNotRevoked(device);

    if (!threadId || !kind) {
      try {
        const origin = await resolveWorkOrigin(contentRef, revision);
        if (!threadId) threadId = origin.threadId;
        if (!kind) kind = origin.kind;
      } catch (error) {
        if (error instanceof UpstreamError && GONE_STATUS.has(error.status)) {
          throw new HttpError(404, 'work_not_found', 'No such work');
        }
        throw upstreamFailure(error);
      }
    }

    const isHtml = kind === 'html' && Boolean(threadId);
    const expected = { isHtml, revision, body: noteBody, quote: rawQuote, prefix, suffix };
    deps.requireNotRevoked(device);

    const loadOrPrepare = async (): Promise<{ reviewId: string; reviewRevision: number; review?: UpstreamContentReview }> => {
      if (isHtml && threadId) {
        const current = await s.upstream.json<{ view?: UpstreamContentReviewView | null }>(
          'POST',
          '/api/content-reviews/html-work',
          { contentRef, ownerRevision: revision, threadId },
        );
        if (current.view?.review?.reviewId && current.view.review.revision) {
          return {
            reviewId: current.view.review.reviewId,
            reviewRevision: current.view.review.revision,
            review: current.view.review,
          };
        }
        const prepared = await s.upstream.json<UpstreamContentReviewView>('POST', '/api/content-reviews/prepare', {
          htmlWork: { contentRef, ownerRevision: revision, threadId },
          operationId: `prepare-${operationId}`,
        });
        if (!prepared.review?.reviewId || !prepared.review.revision) {
          throw new HttpError(502, 'upstream_error', 'Cat Café prepared a review without an id');
        }
        return {
          reviewId: prepared.review.reviewId,
          reviewRevision: prepared.review.revision,
          review: prepared.review,
        };
      }
      const prepared = await s.upstream.json<UpstreamContentReviewView>('POST', '/api/content-reviews/prepare', {
        publication: { contentRef, ownerRevision: revision },
        operationId: `prepare-${operationId}`,
      });
      if (!prepared.review?.reviewId || !prepared.review.revision) {
        throw new HttpError(502, 'upstream_error', 'Cat Café prepared a review without an id');
      }
      return {
        reviewId: prepared.review.reviewId,
        reviewRevision: prepared.review.revision,
        review: prepared.review,
      };
    };

    try {
      let ledger = await loadOrPrepare();
      const precheck = await inspectExistingOperation(ledger.review, ledger.reviewId, operationId, expected);
      if (precheck.kind === 'replayed') {
        sendJson(res, 200, {
          reviewId: precheck.reviewId,
          revision: precheck.revision,
          annotation: precheck.annotation,
          annotations: precheck.annotations,
          replayed: true,
        });
        return;
      }
      if (precheck.kind === 'reused') {
        throw new HttpError(409, 'operation_reused', 'This annotation operation id was already used with different content');
      }

      const target = isHtml && threadId
        ? { kind: 'rendered_text_quote', ownerRevision: revision, threadId, quote: rawQuote, prefix, suffix }
        : { kind: 'text_quote', quote: rawQuote };

      for (let attempt = 0; attempt < 2; attempt++) {
        deps.requireNotRevoked(device);
        const answer = await s.upstream.send(
          'POST',
          `/api/content-reviews/${encodeURIComponent(ledger.reviewId)}/annotations`,
          { expectedRevision: ledger.reviewRevision, operationId, body: noteBody, target },
        );
        if (answer.status >= 200 && answer.status < 300) {
          const payload = answer.body as (UpstreamContentReviewView & { replayed?: boolean }) | null;
          const review = payload?.review;
          const annotations = mapAnnotations(s.store, review?.annotations);
          const created =
            annotations.find((_, idx) => review?.annotations?.[idx]?.operationId === operationId) ??
            annotations[annotations.length - 1] ??
            null;
          sendJson(res, payload?.replayed ? 200 : 201, {
            reviewId: review?.reviewId ?? ledger.reviewId,
            revision: review?.revision ?? ledger.reviewRevision + 1,
            annotation: created,
            annotations,
            ...(payload?.replayed ? { replayed: true } : {}),
          });
          return;
        }
        if (answer.status === 409) {
          const errCode = extractUpstreamErrorCode(answer.body);
          const fresh = await s.upstream.json<UpstreamContentReviewView>(
            'GET',
            `/api/content-reviews/${encodeURIComponent(ledger.reviewId)}`,
          );
          const recheck = await inspectExistingOperation(fresh.review, ledger.reviewId, operationId, expected);
          if (recheck.kind === 'replayed') {
            sendJson(res, 200, {
              reviewId: recheck.reviewId,
              revision: recheck.revision,
              annotation: recheck.annotation,
              annotations: recheck.annotations,
              replayed: true,
            });
            return;
          }
          if (recheck.kind === 'reused' || errCode === 'operation_reused') {
            throw new HttpError(409, 'operation_reused', 'This annotation operation id was already used with different content');
          }
          if (attempt === 0 && (errCode === 'revision_conflict' || !errCode) && fresh.review?.reviewId && fresh.review.revision) {
            ledger = { reviewId: fresh.review.reviewId, reviewRevision: fresh.review.revision, review: fresh.review };
            continue;
          }
          throw new HttpError(409, 'annotation_conflict', 'Annotations changed elsewhere; try again');
        }
        if (GONE_STATUS.has(answer.status)) throw new HttpError(404, 'work_not_found', 'No such work');
        if (answer.status === 400) throw new HttpError(400, 'bad_request', 'Invalid annotation payload');
        throw new HttpError(502, 'upstream_error', `Cat Café answered ${answer.status}`);
      }
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (error instanceof UpstreamError && GONE_STATUS.has(error.status)) {
        throw new HttpError(404, 'work_not_found', 'No such work');
      }
      throw upstreamFailure(error);
    }
  }

  return { listWorks, workDetail, workContent, getAnnotations, createAnnotation };
}
