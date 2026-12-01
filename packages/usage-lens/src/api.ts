import type {
  PluginHostActionContext,
  PluginStorageHost,
  PluginUsageHost,
} from '@clowder-ai/plugin-sdk';
import { costKindOf, toApiRow, type UsageRecord } from './model.js';
import type { AgentGroup, IndexCounts, PageQuery, ThreadGroup, UsageIndex } from './store.js';
import { readCheckpoint, type BackfillCheckpoint, type SyncOptions, type SyncResult } from './sync.js';

export interface HttpResult {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export interface ApiDeps {
  readonly pluginInstanceId: string;
  readonly pluginId: string;
  readonly contractVersion: string;
  readonly usage: PluginUsageHost | undefined;
  readonly storage: PluginStorageHost;
  readonly index: UsageIndex | undefined;
  readonly storeError: string | undefined;
  readonly sync: (options: SyncOptions) => Promise<SyncResult>;
  readonly checkpoint: () => Promise<BackfillCheckpoint | null>;
  readonly lastSync: () => (SyncResult & { readonly at: number }) | null;
  /** Host-authored conversation titles for an exact owner-visible candidate set. */
  readonly threadLabels: (threadIds: readonly string[]) => Promise<Record<string, string | null>>;
  readonly log: (level: 'debug' | 'info' | 'warn' | 'error', message: string, fields?: Record<string, unknown>) => void;
}

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
} as const;

const CSV_HEADERS = {
  'content-type': 'text/csv; charset=utf-8',
  'cache-control': 'no-store',
} as const;

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;
const CSV_ROW_LIMIT = 20_000;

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

function formatUsd(value: number, estimated: boolean): string {
  return `${estimated ? '≈' : ''}$${value.toFixed(4)}`;
}

function formatTime(ms: number | null): string {
  if (ms === null) return '—';
  const date = new Date(ms);
  const pad = (part: number) => String(part).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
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
      cost: usage.costUsd === undefined ? '—' : formatUsd(usage.costUsd, kind !== 'exact'),
      costKind: kind,
      lastAt: formatTime(record.recordedAt),
    },
  };
}

function shortThread(threadId: string): string {
  return threadId.length > 8 ? `${threadId.slice(0, 8)}…` : threadId;
}

function costs(counts: IndexCounts) {
  return {
    tokens: counts.tokens,
    tokensLabel: formatTokens(counts.tokens),
    exactCostUsd: counts.exactCostUsd,
    exactCostLabel: formatUsd(counts.exactCostUsd, false),
    estimatedCostUsd: counts.estimatedCostUsd,
    estimatedCostLabel: formatUsd(counts.estimatedCostUsd, true),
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

async function statusPayload(deps: ApiDeps) {
  const checkpoint = deps.index ? await deps.checkpoint().catch(() => null) : null;
  const lastSync = deps.lastSync();
  const counts = deps.index?.counts();
  const available = deps.usage !== undefined && deps.index !== undefined;
  return {
    available,
    unavailable: !available,
    ready: available && (counts?.rows ?? 0) > 0,
    state: available ? ((counts?.rows ?? 0) > 0 ? 'ready' : 'empty') : 'unavailable',
    ...(available ? {} : { reason: deps.usage === undefined ? 'host-usage-unavailable' : deps.storeError ?? 'index-unavailable' }),
    pluginId: deps.pluginId,
    contractVersion: deps.contractVersion,
    index: counts ? indexView(counts) : null,
    checkpoint: checkpoint
      ? {
          phase: checkpoint.phase,
          completedAt: checkpoint.completedAt ?? null,
          lastRecordedAt: checkpoint.lastRecordedAt ?? null,
        }
      : null,
    lastRecordedLabel: formatTime(counts?.lastRecordedAt ?? null),
    sync: lastSync
      ? {
          state: lastSync.state,
          pages: lastSync.pages,
          rowsSeen: lastSync.rowsSeen,
          rowsWritten: lastSync.rowsWritten,
          hasMore: lastSync.hasMore,
          at: lastSync.at,
          atLabel: formatTime(lastSync.at),
        }
      : null,
    activity: null,
  };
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
    exactCostLabel: formatUsd(group.exactCostUsd, false),
    estimatedCostLabel: formatUsd(group.estimatedCostUsd, true),
  };
}

function agentGroupView(group: AgentGroup) {
  return {
    ...group,
    lastRecordedLabel: formatTime(group.lastRecordedAt),
    tokensLabel: formatTokens(group.tokens),
    exactCostLabel: formatUsd(group.exactCostUsd, false),
    estimatedCostLabel: formatUsd(group.estimatedCostUsd, true),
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

function csvPayload(deps: ApiDeps, filter: PageQuery): HttpResult {
  const total = deps.index!.totals(filter).rows;
  const records = deps.index!.allRows(filter, CSV_ROW_LIMIT);
  const lines = [CSV_COLUMNS.join(','), ...records.map((record) => csvRow(record).join(','))];
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
  return {
    status: 200,
    headers: {
      ...CSV_HEADERS,
      'content-disposition': `attachment; filename="usage-lens-${stamp}.csv"`,
      'x-usage-lens-rows': String(records.length),
      ...(total > records.length ? { 'x-usage-lens-truncated': 'true' } : {}),
    },
    // Excel needs the BOM to read the file as UTF-8.
    body: `\uFEFF${lines.join('\r\n')}\r\n`,
  };
}

function csvUrl(pluginId: string, origin: string, query: Record<string, unknown>): string | undefined {
  let base: URL;
  try {
    base = new URL(origin);
  } catch {
    return undefined;
  }
  if (base.protocol !== 'http:' && base.protocol !== 'https:') return undefined;
  const params = new URLSearchParams({ view: 'csv', range: queryString(query, 'range') ?? 'all' });
  for (const key of ['sinceMs', 'untilMs', 'threadId', 'catId', 'model'] as const) {
    const value = queryString(query, key);
    if (value !== undefined) params.set(key, value);
  }
  return `${base.origin}/api/plugins/${encodeURIComponent(pluginId)}/api?${params.toString()}`;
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

export async function handleApi(
  input: unknown,
  context: PluginHostActionContext | undefined,
  deps: ApiDeps,
): Promise<HttpResult> {
  if (context?.kind !== 'owner-http-request') return json(403, { error: 'owner-request-required' });
  if (context.pluginInstanceId !== deps.pluginInstanceId) return json(403, { error: 'owner-request-required' });
  if (!isRecord(input) || !isRecord(input['request'])) return json(400, { error: 'invalid-request' });
  const request = input['request'];
  const method = typeof request['method'] === 'string' ? request['method'].toUpperCase() : '';
  if (method !== 'GET' && method !== 'POST') return json(405, { error: 'invalid-method' });
  if (context.operation !== (method === 'GET' ? 'read' : 'write')) return json(403, { error: 'invalid-owner-operation' });
  await context.assertCurrent();

  const query = isRecord(request['query']) ? request['query'] : {};

  if (method === 'POST') {
    const body = isRecord(request['body']) ? request['body'] : {};
    const action = typeof body['action'] === 'string' ? body['action'] : '';
    if (action !== 'sync' && action !== 'resync') return json(400, { error: 'unknown-action' });
    if (deps.usage === undefined) return unavailable();
    if (deps.index === undefined) return indexError(deps);
    const maxPages = typeof body['maxPages'] === 'number' ? body['maxPages'] : 5;
    const result = await deps.sync({
      maxPages,
      reset: action === 'resync',
      ...(context.signal ? { signal: context.signal } : {}),
    });
    const status = await statusPayload(deps);
    return json(200, { sync: result, status });
  }

  const view = queryString(query, 'view') ?? 'status';
  const filter = rangeBounds(query);

  if (view === 'status') return json(200, await statusPayload(deps));
  if (deps.usage === undefined) return unavailable();
  if (deps.index === undefined) return indexError(deps);

  // A read repairs the local index first; every pass is bounded and resumable.
  if (view !== 'status') {
    await deps.sync({ maxPages: 2, ...(context.signal ? { signal: context.signal } : {}) }).catch((error: unknown) => {
      deps.log('warn', 'usage-lens.sync.failed', {
        message: error instanceof Error ? error.message : 'unknown',
      });
    });
  }

  const page = pageQuery(query, filter);
  const index = deps.index;
  const indexCounts = indexView(index.counts());
  const flags = rangeFlags(query);

  switch (view) {
    case 'rows': {
      const { items, total } = index.listRows(page);
      const labels = await deps.threadLabels([...new Set(items.map((item) => item.threadId))]);
      return json(200, {
        available: true,
        unavailable: false,
        state: 'ready',
        view,
        ...flags,
        index: indexCounts,
        ...pageOf(
          items.map((item) => rowView(item, labels[item.threadId])),
          total,
          page.limit,
          page.offset,
        ),
      });
    }
    case 'threads': {
      const { items, total } = index.groupThreads(page);
      const labels = await deps.threadLabels(items.map((item) => item.key));
      return json(200, {
        available: true,
        unavailable: false,
        state: 'ready',
        view,
        ...flags,
        index: indexCounts,
        ...pageOf(
          items.map((item) => threadGroupView(item, labels[item.key])),
          total,
          page.limit,
          page.offset,
        ),
      });
    }
    case 'agents': {
      const { items, total } = index.groupAgents(page);
      return json(200, {
        available: true,
        unavailable: false,
        state: 'ready',
        view,
        ...flags,
        index: indexCounts,
        ...pageOf(items.map(agentGroupView), total, page.limit, page.offset),
      });
    }
    case 'summary': {
      const totals = index.totals(filter);
      return json(200, {
        available: true,
        unavailable: false,
        state: 'ready',
        view,
        ...flags,
        range: filter,
        index: indexView(totals),
      });
    }
    case 'beside': {
      const totals = index.totals(filter);
      const agents = index.groupAgents({ ...filter, limit: 5, offset: 0 });
      const recent = index.listRows({ ...filter, limit: 5, offset: 0 });
      const labels = await deps.threadLabels([...new Set(recent.items.map((item) => item.threadId))]);
      return json(200, {
        available: true,
        unavailable: false,
        state: 'ready',
        view,
        ...flags,
        index: indexView(totals),
        agents: agents.items.map(agentGroupView),
        recent: recent.items.map((item) => rowView(item, labels[item.threadId])),
      });
    }
    case 'csv': {
      const origin = queryString(query, 'origin');
      if (origin !== undefined) {
        // The panel asks for a browser-openable download without building a URL itself.
        const url = csvUrl(deps.pluginId, origin, query);
        return url === undefined
          ? json(400, { error: 'invalid-origin' })
          : json(200, { ok: true, act: 'openUrl', args: { url } });
      }
      return csvPayload(deps, { ...filter, limit: CSV_ROW_LIMIT, offset: 0 });
    }
    default:
      return json(400, { error: 'unknown-view' });
  }
}
