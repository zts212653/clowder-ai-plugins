import type { OwnerHttpContext, StorageHost, UsageHost } from './host.js';
import { costKindOf, toApiRow, type UsageRecord } from './model.js';
import type { AgentGroup, IndexCounts, PageQuery, ThreadGroup, UsageIndex } from './store.js';
import { readCheckpoint, type BackfillCheckpoint, type SyncOptions, type SyncResult } from './sync.js';

export interface HttpResult {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

/** The Host cap for one `threads.list({threadIds})` candidate read. */
const THREAD_CANDIDATE_CHUNK = 5_000;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;
const CSV_ROW_LIMIT = 20_000;
/** The Host buffers plugin response bodies up to 1 MiB; keep the export under it. */
const CSV_BYTE_LIMIT = 1024 * 1024 - 4096;

export interface ThreadRef {
  readonly id: string;
  readonly title: string | null;
}

export interface ApiDeps {
  readonly pluginInstanceId: string;
  readonly pluginId: string;
  readonly contractVersion: string;
  readonly usage: UsageHost | undefined;
  readonly storage: StorageHost;
  readonly index: UsageIndex | undefined;
  readonly storeError: string | undefined;
  readonly sync: (ownerId: string, options: SyncOptions) => Promise<SyncResult>;
  readonly checkpoint: (ownerId: string) => Promise<BackfillCheckpoint | null>;
  readonly lastSync: (ownerId: string) => (SyncResult & { readonly at: number }) | null;
  /** Current Host-visible threads for an exact candidate set. */
  readonly listThreads: (threadIds: readonly string[]) => Promise<readonly ThreadRef[]>;
  readonly log: (level: 'debug' | 'info' | 'warn' | 'error', message: string, fields?: Record<string, unknown>) => void;
}

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
} as const;

const CSV_HEADERS = {
  // `octet-stream` makes the browser save the response; the Host does not allow
  // a plugin-set `content-disposition`, so the filename comes from the URL.
  'content-type': 'application/octet-stream',
  'cache-control': 'no-store',
} as const;

function json(status: number, payload: unknown): HttpResult {
  return { status, headers: JSON_HEADERS, body: JSON.stringify(payload) };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function queryString(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key];
  if (typeof value === 'string') return value.length > 0 ? value : undefined;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  return undefined;
}

function queryInteger(source: Record<string, unknown>, key: string): number | undefined {
  const raw = queryString(source, key);
  if (raw === undefined || !/^\d+$/.test(raw)) return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : undefined;
}

function queryTime(source: Record<string, unknown>, key: string): number | undefined {
  const raw = queryString(source, key);
  if (raw === undefined) return undefined;
  if (/^\d+$/.test(raw)) return Number(raw);
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Panel ranges resolve to the same closed interval the Host contract uses. */
function rangeBounds(query: Record<string, unknown>): { sinceMs?: number; untilMs?: number } {
  const range = queryString(query, 'range');
  if (range === 'all' || range === undefined) {
    const since = queryTime(query, 'sinceMs') ?? queryTime(query, 'since');
    const until = queryTime(query, 'untilMs') ?? queryTime(query, 'until');
    return { ...(since !== undefined ? { sinceMs: since } : {}), ...(until !== undefined ? { untilMs: until } : {}) };
  }
  const days = range === '7d' ? 7 : range === '30d' ? 30 : range === '90d' ? 90 : undefined;
  if (days === undefined) return {};
  return { sinceMs: Date.now() - days * 24 * 60 * 60 * 1000 };
}

function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(value);
}

/**
 * Exact `$x`, estimated `≈$x`, and an unrecoverable flag `$x?` stay visually
 * distinct so a missing historical flag is never shown as either certainty.
 */
function formatCost(value: number | undefined, kind: 'exact' | 'estimated' | 'unknown' | 'none'): string {
  if (value === undefined || kind === 'none') return '—';
  if (kind === 'estimated') return `≈$${value.toFixed(4)}`;
  if (kind === 'unknown') return `$${value.toFixed(4)}?`;
  return `$${value.toFixed(4)}`;
}

function formatTime(ms: number | null): string {
  if (ms === null) return '—';
  const date = new Date(ms);
  const pad = (part: number) => String(part).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function shortThread(threadId: string): string {
  return threadId.length > 8 ? `${threadId.slice(0, 8)}…` : threadId;
}

function rowView(record: UsageRecord, threadLabel?: string | null) {
  const usage = record.usage;
  const tokens = usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
  const kind = costKindOf(record);
  return {
    ...toApiRow(record),
    display: {
      title: `${record.catId} · ${record.model}`,
      sub: threadLabel ?? shortThread(record.threadId),
      threadLabel: threadLabel ?? shortThread(record.threadId),
      tokens: tokens > 0 ? formatTokens(tokens) : '—',
      cost: formatCost(usage.costUsd, kind),
      costKind: kind,
      lastAt: formatTime(record.recordedAt),
    },
  };
}

function costs(counts: IndexCounts) {
  return {
    tokens: counts.tokens,
    tokensLabel: formatTokens(counts.tokens),
    exactCostUsd: counts.exactCostUsd,
    exactCostLabel: formatCost(counts.exactCostUsd, 'exact'),
    estimatedCostUsd: counts.estimatedCostUsd,
    estimatedCostLabel: formatCost(counts.estimatedCostUsd, 'estimated'),
    unknownCostUsd: counts.unknownCostUsd,
    unknownCostLabel: formatCost(counts.unknownCostUsd, 'unknown'),
  };
}

function indexView(counts: IndexCounts) {
  return {
    rows: counts.rows,
    threads: counts.threads,
    agents: counts.agents,
    firstRecordedAt: counts.firstRecordedAt,
    lastRecordedAt: counts.lastRecordedAt,
    ...costs(counts),
  };
}

function syncView(result: (SyncResult & { readonly at?: number }) | null) {
  if (result === null) return null;
  return {
    state: result.state,
    pages: result.pages,
    rowsSeen: result.rowsSeen,
    rowsWritten: result.rowsWritten,
    hasMore: result.hasMore,
    ...(result.error ? { error: result.error } : {}),
    ...(result.at !== undefined ? { at: result.at, atLabel: formatTime(result.at) } : {}),
  };
}

function rangeFlags(query: Record<string, unknown>) {
  const range = queryString(query, 'range') ?? 'all';
  return {
    range,
    rangeAll: range === 'all',
    range7d: range === '7d',
    range30d: range === '30d',
  };
}

/**
 * A completed full pass is the durable marker: `phase === 'incremental'` with a
 * `completedAt` means this database was walked end to end. The checkpoint must
 * also belong to the same index generation, otherwise a stale position from a
 * replaced database could certify an empty one. A later incremental tail being
 * mid-flight does not shrink the covered range; that is `sync.hasMore`.
 */
function completeness(checkpoint: BackfillCheckpoint | null, indexId: string): boolean {
  return checkpoint?.indexId === indexId
    && checkpoint.phase === 'incremental'
    && checkpoint.completedAt !== undefined;
}

function pageOf(items: readonly unknown[], total: number, limit: number, offset: number) {
  return {
    items,
    total,
    limit,
    offset,
    hasMore: offset + items.length < total,
    nextOffset: offset + items.length < total ? offset + items.length : null,
  };
}

function threadGroupView(group: ThreadGroup, title?: string | null) {
  return {
    ...group,
    label: typeof title === 'string' && title.trim().length > 0 ? title : shortThread(group.key),
    lastRecordedLabel: formatTime(group.lastRecordedAt),
    tokensLabel: formatTokens(group.tokens),
    exactCostLabel: formatCost(group.exactCostUsd, 'exact'),
    estimatedCostLabel: formatCost(group.estimatedCostUsd, 'estimated'),
    unknownCostLabel: formatCost(group.unknownCostUsd, 'unknown'),
  };
}

function agentGroupView(group: AgentGroup) {
  return {
    ...group,
    lastRecordedLabel: formatTime(group.lastRecordedAt),
    tokensLabel: formatTokens(group.tokens),
    exactCostLabel: formatCost(group.exactCostUsd, 'exact'),
    estimatedCostLabel: formatCost(group.estimatedCostUsd, 'estimated'),
    unknownCostLabel: formatCost(group.unknownCostUsd, 'unknown'),
  };
}

function csvCell(value: unknown): string {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

const CSV_COLUMNS = [
  'recordedAt',
  'invocationId',
  'threadId',
  'catId',
  'model',
  'provider',
  'carrier',
  'accountRef',
  'intent',
  'status',
  'inputTokens',
  'outputTokens',
  'totalTokens',
  'cacheReadTokens',
  'cacheCreationTokens',
  'costUsd',
  'costKind',
  'durationMs',
  'numTurns',
  'toolNative',
  'toolMcp',
  'toolSkill',
] as const;

function csvRow(record: UsageRecord): string[] {
  const usage = record.usage;
  return [
    new Date(record.recordedAt).toISOString(),
    record.invocationId,
    record.threadId,
    record.catId,
    record.model,
    record.provider,
    record.carrier,
    record.accountRef ?? '',
    record.intent,
    record.status,
    usage.inputTokens,
    usage.outputTokens,
    usage.totalTokens,
    usage.cacheReadTokens,
    usage.cacheCreationTokens,
    usage.costUsd,
    costKindOf(record),
    usage.durationMs,
    usage.numTurns,
    record.toolCounts?.native,
    record.toolCounts?.mcp,
    record.toolCounts?.skill,
  ].map(csvCell);
}

interface BuiltCsv {
  readonly body: string;
  readonly rows: number;
  readonly truncated: boolean;
  readonly stamp: string;
}

function buildCsv(deps: ApiDeps, ownerId: string, scopeId: string, query: PageQuery): BuiltCsv {
  const index = deps.index!;
  const total = index.totals(ownerId, scopeId, query).rows;
  const records = index.allRows(ownerId, scopeId, query, CSV_ROW_LIMIT);
  const header = CSV_COLUMNS.join(',');
  const lines = [header];
  let bytes = Buffer.byteLength(`\uFEFF${header}\r\n`);
  for (const record of records) {
    const line = csvRow(record).join(',');
    const lineBytes = Buffer.byteLength(`${line}\r\n`);
    if (bytes + lineBytes > CSV_BYTE_LIMIT) break;
    lines.push(line);
    bytes += lineBytes;
  }
  // Excel needs the BOM to read the file as UTF-8.
  const body = `\uFEFF${lines.join('\r\n')}\r\n`;
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
  return { body, rows: lines.length - 1, truncated: lines.length - 1 < total, stamp };
}

function csvResponse(built: BuiltCsv): HttpResult {
  return {
    status: 200,
    headers: { ...CSV_HEADERS, 'content-length': String(Buffer.byteLength(built.body)) },
    body: built.body,
  };
}

function csvFileName(stamp: string, partial: boolean): string {
  return `usage-lens-${stamp}${partial ? '-partial' : ''}.csv`;
}

function csvQuery(query: Record<string, unknown>, redirected: boolean): string {
  const params = new URLSearchParams({ view: 'csv', range: queryString(query, 'range') ?? 'all' });
  for (const key of ['sinceMs', 'untilMs', 'threadId', 'catId', 'model'] as const) {
    const value = queryString(query, key);
    if (value !== undefined) params.set(key, value);
  }
  if (redirected) params.set('redirected', '1');
  return params.toString();
}

function csvUrl(
  pluginId: string,
  origin: string,
  query: Record<string, unknown>,
  stamp: string,
  partial: boolean,
): string | undefined {
  let base: URL;
  try {
    base = new URL(origin);
  } catch {
    return undefined;
  }
  if (base.protocol !== 'http:' && base.protocol !== 'https:') return undefined;
  // The Host forwards `api/:file` to the same action; the browser names the
  // download from this segment because a plugin cannot set content-disposition.
  const file = csvFileName(stamp, partial);
  return `${base.origin}/api/plugins/${encodeURIComponent(pluginId)}/api/${file}?${csvQuery(query, false)}`;
}

function unavailable(): HttpResult {
  return json(200, {
    available: false,
    unavailable: true,
    ready: false,
    state: 'unavailable',
    reason: 'host-usage-unavailable',
    index: null,
    checkpoint: null,
    sync: null,
    partial: false,
    complete: false,
    activity: null,
  });
}

function indexError(deps: ApiDeps): HttpResult {
  return json(200, {
    available: false,
    unavailable: true,
    ready: false,
    state: 'error',
    reason: deps.storeError ?? 'index-unavailable',
    index: null,
    checkpoint: null,
    sync: null,
    partial: false,
    complete: false,
    activity: null,
  });
}

function pageQuery(query: Record<string, unknown>, filter: { sinceMs?: number; untilMs?: number }): PageQuery {
  const limit = Math.min(MAX_LIMIT, Math.max(1, queryInteger(query, 'limit') ?? DEFAULT_LIMIT));
  const offset = queryInteger(query, 'offset') ?? 0;
  const threadId = queryString(query, 'threadId');
  const catId = queryString(query, 'catId');
  const model = queryString(query, 'model');
  return {
    ...filter,
    limit,
    offset,
    ...(threadId ? { threadId } : {}),
    ...(catId ? { catId } : {}),
    ...(model ? { model } : {}),
  };
}

/**
 * Revalidate every materialized thread against the Host's current directory and
 * open a request-owned visibility scope. Concurrent requests get distinct scope
 * ids, so one request can never widen another request's authorization set.
 */
async function openVisibleScope(deps: ApiDeps, ownerId: string): Promise<string | undefined> {
  const index = deps.index!;
  try {
    const threadIds = index.distinctThreads(ownerId);
    if (threadIds.length === 0) return index.beginVisibilityScope([]);
    const visible = new Set<string>();
    for (let offset = 0; offset < threadIds.length; offset += THREAD_CANDIDATE_CHUNK) {
      const chunk = threadIds.slice(offset, offset + THREAD_CANDIDATE_CHUNK);
      const found = await deps.listThreads(chunk);
      for (const thread of found) visible.add(thread.id);
    }
    return index.beginVisibilityScope([...visible]);
  } catch (error) {
    deps.log('warn', 'usage-lens.visibility.failed', {
      message: error instanceof Error ? error.message : 'unknown',
    });
    return undefined;
  }
}

async function statusPayload(deps: ApiDeps, ownerId: string) {
  const checkpoint = deps.index ? await deps.checkpoint(ownerId).catch(() => null) : null;
  const last = deps.lastSync(ownerId);
  const available = deps.usage !== undefined && deps.index !== undefined;
  // Nothing is readable without the usage port, so do not revalidate or count then.
  let scopeId: string | undefined;
  try {
    if (available) scopeId = await openVisibleScope(deps, ownerId);
    const visible = scopeId !== undefined;
    const counts = available && visible ? deps.index!.countsVisible(ownerId, scopeId!) : null;
    // A checkpoint from another index generation cannot certify this database.
    const complete = available && deps.index !== undefined
      ? completeness(checkpoint, deps.index.indexId)
      : false;
    return {
      available,
      unavailable: !available,
      ready: available && complete,
      state: !available
        ? deps.usage === undefined ? 'unavailable' : 'error'
        : !visible
          ? 'visibility-unavailable'
          : complete
            ? 'ready'
            : 'partial',
      partial: available && (!visible || !complete),
      complete,
      ...(!available
        ? { reason: deps.usage === undefined ? 'host-usage-unavailable' : deps.storeError ?? 'index-unavailable' }
        : {}),
      ...(available && !visible ? { reason: 'thread-visibility-unavailable', visibilityUnavailable: true } : {}),
      pluginId: deps.pluginId,
      contractVersion: deps.contractVersion,
      index: counts ? indexView(counts) : null,
      // The raw checkpoint stays internal; only the covered generation is public.
      checkpoint: checkpoint
        ? { phase: checkpoint.phase, completedAt: checkpoint.completedAt ?? null }
        : null,
      lastRecordedLabel: formatTime(counts?.lastRecordedAt ?? null),
      sync: syncView(last),
      activity: null,
    };
  } finally {
    if (scopeId !== undefined) deps.index?.endVisibilityScope(scopeId);
  }
}

/** Page-scoped titles only; a failed read falls back to the short id, not access. */
async function threadLabels(
  deps: ApiDeps,
  threadIds: readonly string[],
): Promise<Record<string, string | null>> {
  const unique = [...new Set(threadIds)];
  if (unique.length === 0) return {};
  try {
    const threads = await deps.listThreads(unique);
    return Object.fromEntries(threads.map((thread) => [thread.id, thread.title]));
  } catch {
    return {};
  }
}

function visibilityUnavailable(sync: SyncResult, flags: Record<string, unknown>): HttpResult {
  return json(200, {
    available: true,
    unavailable: false,
    state: 'visibility-unavailable',
    visibilityUnavailable: true,
    partial: true,
    complete: false,
    reason: 'thread-visibility-unavailable',
    ...flags,
    index: null,
    sync: syncView(sync),
    items: [],
    total: 0,
    limit: 0,
    offset: 0,
    hasMore: false,
    nextOffset: null,
  });
}

function ownerContext(value: unknown): OwnerHttpContext | undefined {
  if (!isRecord(value) || value['kind'] !== 'owner-http-request') return undefined;
  if (typeof value['userId'] !== 'string' || value['userId'].length === 0) return undefined;
  if (typeof value['pluginInstanceId'] !== 'string' || value['pluginInstanceId'].length === 0) return undefined;
  if (value['operation'] !== 'read' && value['operation'] !== 'write') return undefined;
  if (typeof value['assertCurrent'] !== 'function') return undefined;
  return value as unknown as OwnerHttpContext;
}

export async function handleApi(
  input: unknown,
  context: unknown,
  deps: ApiDeps,
): Promise<HttpResult> {
  const owner = ownerContext(context);
  if (owner === undefined) return json(403, { error: 'owner-request-required' });
  if (owner.pluginInstanceId !== deps.pluginInstanceId) return json(403, { error: 'owner-request-required' });
  const ownerId = owner.userId.trim();
  if (ownerId.length === 0) return json(403, { error: 'owner-request-required' });
  if (!isRecord(input) || !isRecord(input['request'])) return json(400, { error: 'invalid-request' });
  const request = input['request'];
  const method = typeof request['method'] === 'string' ? request['method'].toUpperCase() : '';
  if (method !== 'GET' && method !== 'POST') return json(405, { error: 'invalid-method' });
  if (owner.operation !== (method === 'GET' ? 'read' : 'write')) return json(403, { error: 'invalid-owner-operation' });
  await owner.assertCurrent();

  const query = isRecord(request['query']) ? request['query'] : {};
  const requestedPath = typeof request['path'] === 'string' ? request['path'] : '';
  const requestedFile = requestedPath.split('/').pop() ?? '';

  if (method === 'POST') {
    const body = isRecord(request['body']) ? request['body'] : {};
    const action = typeof body['action'] === 'string' ? body['action'] : '';
    if (action !== 'sync' && action !== 'resync') return json(400, { error: 'unknown-action' });
    if (deps.usage === undefined) return unavailable();
    if (deps.index === undefined) return indexError(deps);
    const maxPages = typeof body['maxPages'] === 'number' ? body['maxPages'] : 5;
    const result = await deps.sync(ownerId, {
      maxPages,
      reset: action === 'resync',
      ...(owner.signal ? { signal: owner.signal } : {}),
    });
    const status = await statusPayload(deps, ownerId);
    // `rows` on the raw result is the owner-wide index size; keep it internal.
    return json(200, { sync: syncView(result), status });
  }

  const view = queryString(query, 'view') ?? 'status';
  const filter = rangeBounds(query);
  const flags = rangeFlags(query);

  if (view === 'status') return json(200, await statusPayload(deps, ownerId));
  if (deps.usage === undefined) return unavailable();
  if (deps.index === undefined) return indexError(deps);

  // A read repairs the local index first; every pass is bounded and resumable.
  const sync = await deps.sync(ownerId, {
    maxPages: 2,
    ...(owner.signal ? { signal: owner.signal } : {}),
  }).catch((): SyncResult => ({
    state: 'error',
    pages: 0,
    rowsSeen: 0,
    rowsWritten: 0,
    hasMore: true,
    rows: 0,
    error: 'sync-failed',
  }));
  const index = deps.index;
  const scopeId = await openVisibleScope(deps, ownerId);
  if (scopeId === undefined) {
    if (view === 'csv') return json(503, { error: 'thread-visibility-unavailable' });
    return visibilityUnavailable(sync, flags);
  }
  try {
    const checkpoint = await deps.checkpoint(ownerId).catch(() => null);
    const complete = completeness(checkpoint, index.indexId);
    const counts = index.countsVisible(ownerId, scopeId);
    const common = {
      available: true,
      unavailable: false,
      state: complete ? 'ready' : 'partial',
      partial: !complete,
      complete,
      ...flags,
      index: indexView(counts),
      sync: syncView(sync),
    };
    const page = pageQuery(query, filter);

    switch (view) {
      case 'rows': {
        const { items, total } = index.listRows(ownerId, scopeId, page);
        const labels = await threadLabels(deps, items.map((item) => item.threadId));
        return json(200, {
          ...common,
          view,
          ...pageOf(items.map((item) => rowView(item, labels[item.threadId])), total, page.limit, page.offset),
        });
      }
      case 'threads': {
        const { items, total } = index.groupThreads(ownerId, scopeId, page);
        const labels = await threadLabels(deps, items.map((item) => item.key));
        return json(200, {
          ...common,
          view,
          ...pageOf(
            items.map((item) => threadGroupView(item, labels[item.key])),
            total,
            page.limit,
            page.offset,
          ),
        });
      }
      case 'agents': {
        const { items, total } = index.groupAgents(ownerId, scopeId, page);
        return json(200, {
          ...common,
          view,
          ...pageOf(items.map(agentGroupView), total, page.limit, page.offset),
        });
      }
      case 'summary': {
        return json(200, {
          ...common,
          view,
          range: filter,
          index: indexView(index.totals(ownerId, scopeId, page)),
        });
      }
      case 'beside': {
        if (page.threadId === undefined) {
          // No conversation context means no usage at all, not the global total.
          return json(200, {
            ...common,
            view,
            state: 'empty',
            hasThread: false,
            noThread: true,
            index: null,
            agents: [],
            recent: [],
            note: 'thread-context-missing',
          });
        }
        const agents = index.groupAgents(ownerId, scopeId, { ...page, limit: 5, offset: 0 });
        const recent = index.listRows(ownerId, scopeId, { ...page, limit: 5, offset: 0 });
        const labels = await threadLabels(deps, [...new Set(recent.items.map((item) => item.threadId))]);
        return json(200, {
          ...common,
          view,
          hasThread: true,
          index: indexView(index.totals(ownerId, scopeId, page)),
          agents: agents.items.map(agentGroupView),
          recent: recent.items.map((item) => rowView(item, labels[item.threadId])),
        });
      }
      case 'csv': {
        const built = buildCsv(deps, ownerId, scopeId, page);
        const origin = queryString(query, 'origin');
        if (origin !== undefined) {
          // The panel asks for a browser download without building the URL itself.
          const url = csvUrl(deps.pluginId, origin, query, built.stamp, built.truncated || !complete);
          return url === undefined
            ? json(400, { error: 'invalid-origin' })
            : json(200, { ok: true, act: 'openUrl', args: { url } });
        }
        // The bytes just built are the truth. Never serve an unlabeled
        // truncated export: upgrade the name whenever the final content is
        // partial, even on the redirected hop. A stale `-partial` name may be
        // downgraded only once, so a growing range cannot oscillate.
        const partial = built.truncated || !complete;
        const redirected = queryString(query, 'redirected') === '1';
        const isCsvName = requestedFile.endsWith('.csv');
        const nameHasPartial = /-partial\.csv$/u.test(requestedFile);
        const target = isCsvName && partial && !nameHasPartial
          ? true
          : isCsvName && !partial && nameHasPartial && !redirected
            ? false
            : undefined;
        if (target !== undefined) {
          const location = `/api/plugins/${encodeURIComponent(deps.pluginId)}/api/`
            + `${csvFileName(built.stamp, target)}?${csvQuery(query, true)}`;
          return { status: 302, headers: { location }, body: '' };
        }
        return csvResponse(built);
      }
      default:
        return json(400, { error: 'unknown-view' });
    }
  } finally {
    index.endVisibilityScope(scopeId);
  }
}
