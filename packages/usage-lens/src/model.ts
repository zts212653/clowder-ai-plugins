/** Host-reported token/cost facts. Absent values are unknown, never zero. */
export interface TokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  cacheCreation5mTokens?: number;
  cacheCreation1hTokens?: number;
  costUsd?: number;
  costEstimated?: boolean;
  durationMs?: number;
  durationApiMs?: number;
  numTurns?: number;
  contextWindowSize?: number;
  lastTurnInputTokens?: number;
  isCumulativeUsage?: boolean;
  contextUsedTokens?: number;
  contextResetsAtMs?: number;
}
/** The Host may report only some counters, so every counter stays optional. */
export interface ToolCounts {
  native?: number;
  mcp?: number;
  skill?: number;
}

export type CostKind = 'exact' | 'estimated' | 'unknown' | 'none';

/** One Host row, reduced to the facts this plugin indexes. */
export interface UsageRecord {
  readonly invocationId: string;
  readonly threadId: string;
  readonly catId: string;
  readonly model: string;
  readonly provider: string;
  readonly carrier: string;
  /** Host-produced anonymous account reference. Never an owner or login identity. */
  readonly accountRef: string | null;
  readonly intent: string;
  readonly status: string;
  readonly usage: TokenUsage;
  readonly toolCounts: ToolCounts | null;
  readonly recordedAt: number;
}

/** One numeric usage fact and its SQLite column. */
export const TOKEN_COLUMNS = [
  ['inputTokens', 'input_tokens'],
  ['outputTokens', 'output_tokens'],
  ['totalTokens', 'total_tokens'],
  ['cacheReadTokens', 'cache_read_tokens'],
  ['cacheCreationTokens', 'cache_creation_tokens'],
  ['cacheCreation5mTokens', 'cache_creation_5m_tokens'],
  ['cacheCreation1hTokens', 'cache_creation_1h_tokens'],
  ['costUsd', 'cost_usd'],
  ['durationMs', 'duration_ms'],
  ['durationApiMs', 'duration_api_ms'],
  ['numTurns', 'num_turns'],
  ['contextWindowSize', 'context_window_size'],
  ['lastTurnInputTokens', 'last_turn_input_tokens'],
  ['contextUsedTokens', 'context_used_tokens'],
  ['contextResetsAtMs', 'context_resets_at_ms'],
] as const satisfies readonly (readonly [keyof TokenUsage, string])[];

export const BOOLEAN_COLUMNS = [
  ['costEstimated', 'cost_estimated'],
  ['isCumulativeUsage', 'is_cumulative_usage'],
] as const satisfies readonly (readonly [keyof TokenUsage, string])[];

export const TOOL_COLUMNS = [
  ['native', 'tool_native'],
  ['mcp', 'tool_mcp'],
  ['skill', 'tool_skill'],
] as const satisfies readonly (readonly [keyof ToolCounts, string])[];

const MAX_TEXT = 256;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyText(value: unknown, max = MAX_TEXT): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= max ? value : undefined;
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function nonNegativeInteger(value: unknown): number | undefined {
  const number = nonNegativeNumber(value);
  return number !== undefined && Number.isSafeInteger(number) ? number : undefined;
}

function booleanOrUndefined(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function readUsage(value: unknown): TokenUsage {
  if (!isRecord(value)) return {};
  const usage: Record<string, number | boolean> = {};
  for (const [field] of TOKEN_COLUMNS) {
    const number = nonNegativeNumber(value[field]);
    if (number !== undefined) usage[field] = number;
  }
  for (const [field] of BOOLEAN_COLUMNS) {
    const flag = booleanOrUndefined(value[field]);
    if (flag !== undefined) usage[field] = flag;
  }
  return usage as TokenUsage;
}

function readToolCounts(value: unknown): ToolCounts | null {
  if (!isRecord(value)) return null;
  const counts: ToolCounts = {};
  for (const [field] of TOOL_COLUMNS) {
    const count = nonNegativeInteger(value[field]);
    if (count !== undefined) counts[field] = count;
  }
  return Object.keys(counts).length > 0 ? counts : null;
}

/**
 * Read one Host row defensively. A row without a stable key or completion time
 * cannot be ordered or updated and is dropped instead of being indexed as a lie.
 */
export function readUsageRecord(value: unknown): UsageRecord | null {
  if (!isRecord(value)) return null;
  const invocationId = nonEmptyText(value['invocationId']);
  const threadId = nonEmptyText(value['threadId']);
  const catId = nonEmptyText(value['catId']);
  const recordedAt = nonNegativeInteger(value['recordedAt']);
  if (!invocationId || !threadId || !catId || recordedAt === undefined) return null;
  const intent = nonEmptyText(value['intent'], 32);
  const status = nonEmptyText(value['status'], 32);
  return {
    invocationId,
    threadId,
    catId,
    model: nonEmptyText(value['model']) ?? 'unknown',
    provider: nonEmptyText(value['provider']) ?? 'unknown',
    carrier: nonEmptyText(value['carrier']) ?? 'unknown',
    accountRef: nonEmptyText(value['accountRef']) ?? null,
    // The Host contract owns the closed enums; a stored value is never invented.
    intent: intent ?? 'unknown',
    status: status ?? 'unknown',
    usage: readUsage(value['usage']),
    toolCounts: readToolCounts(value['toolCounts']),
    recordedAt,
  };
}

/**
 * The Host says whether a cost was estimated. Some historical carriers saved an
 * actual provider cost without setting the flag, so an absent flag stays
 * unknown: it is neither presented as exact nor merged into the estimated total.
 */
export function costKindOf(record: UsageRecord): CostKind {
  if (record.usage.costUsd === undefined) return 'none';
  if (record.usage.costEstimated === false) return 'exact';
  if (record.usage.costEstimated === true) return 'estimated';
  return 'unknown';
}

/** Prune the usage object down to the facts the Host actually reported. */
export function pruneUsage(usage: TokenUsage): TokenUsage {
  const pruned: Record<string, number | boolean> = {};
  for (const [field] of TOKEN_COLUMNS) {
    const number = usage[field];
    if (number !== undefined) pruned[field] = number;
  }
  for (const [field] of BOOLEAN_COLUMNS) {
    const flag = usage[field];
    if (flag !== undefined) pruned[field] = flag;
  }
  return pruned as TokenUsage;
}

export interface ApiUsageRow {
  readonly invocationId: string;
  readonly threadId: string;
  readonly catId: string;
  readonly model: string;
  readonly provider: string;
  readonly carrier: string;
  readonly accountRef?: string;
  readonly intent: string;
  readonly status: string;
  readonly usage: TokenUsage;
  readonly toolCounts?: ToolCounts;
  readonly costKind: CostKind;
  readonly recordedAt: number;
}

export function toApiRow(record: UsageRecord): ApiUsageRow {
  return {
    invocationId: record.invocationId,
    threadId: record.threadId,
    catId: record.catId,
    model: record.model,
    provider: record.provider,
    carrier: record.carrier,
    ...(record.accountRef ? { accountRef: record.accountRef } : {}),
    intent: record.intent,
    status: record.status,
    usage: pruneUsage(record.usage),
    ...(record.toolCounts ? { toolCounts: record.toolCounts } : {}),
    costKind: costKindOf(record),
    recordedAt: record.recordedAt,
  };
}
