import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import {
  BOOLEAN_COLUMNS,
  TOKEN_COLUMNS,
  TOOL_COLUMNS,
  type ToolCounts,
  type TokenUsage,
  type UsageRecord,
} from './model.js';

// Pre-release schema: version 1 was never published, so the first published
// shape starts at 2 with the owner partition. A local version 1 index is
// rebuilt instead of guessed at.
const SCHEMA_VERSION = 2;

const INSERT_COLUMNS = [
  'owner_id',
  'invocation_id',
  'cat_id',
  'thread_id',
  'model',
  'provider',
  'carrier',
  'account_ref',
  'intent',
  'status',
  ...TOKEN_COLUMNS.map(([, column]) => column),
  ...BOOLEAN_COLUMNS.map(([, column]) => column),
  ...TOOL_COLUMNS.map(([, column]) => column),
  'recorded_at',
  'indexed_at',
] as const;

const PRIMARY_KEY_COLUMNS = new Set(['owner_id', 'invocation_id', 'cat_id']);
const UPDATE_COLUMNS = INSERT_COLUMNS.filter((column) => !PRIMARY_KEY_COLUMNS.has(column));

const UPSERT_SQL = [
  `INSERT INTO invocations (${INSERT_COLUMNS.join(', ')})`,
  `VALUES (${INSERT_COLUMNS.map(() => '?').join(', ')})`,
  'ON CONFLICT(owner_id, invocation_id, cat_id) DO UPDATE SET',
  UPDATE_COLUMNS.map((column) => `${column} = excluded.${column}`).join(', '),
].join('\n');

const RESET_SQL = [
  'DROP TABLE IF EXISTS invocations',
  'DROP TABLE IF EXISTS meta',
  'DROP TABLE IF EXISTS visible_threads',
].join(';\n');

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS invocations (
  owner_id TEXT NOT NULL,
  invocation_id TEXT NOT NULL,
  cat_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  model TEXT NOT NULL,
  provider TEXT NOT NULL,
  carrier TEXT NOT NULL,
  account_ref TEXT,
  intent TEXT NOT NULL,
  status TEXT NOT NULL,
  input_tokens INTEGER,
  output_tokens INTEGER,
  total_tokens INTEGER,
  cache_read_tokens INTEGER,
  cache_creation_tokens INTEGER,
  cache_creation_5m_tokens INTEGER,
  cache_creation_1h_tokens INTEGER,
  cost_usd REAL,
  cost_estimated INTEGER,
  duration_ms INTEGER,
  duration_api_ms INTEGER,
  num_turns INTEGER,
  context_window_size INTEGER,
  last_turn_input_tokens INTEGER,
  is_cumulative_usage INTEGER,
  context_used_tokens INTEGER,
  context_resets_at_ms INTEGER,
  tool_native INTEGER,
  tool_mcp INTEGER,
  tool_skill INTEGER,
  recorded_at INTEGER NOT NULL,
  indexed_at INTEGER NOT NULL,
  PRIMARY KEY (owner_id, invocation_id, cat_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS invocations_recorded ON invocations(owner_id, recorded_at, invocation_id, cat_id);
CREATE INDEX IF NOT EXISTS invocations_thread ON invocations(owner_id, thread_id, recorded_at);
CREATE INDEX IF NOT EXISTS invocations_agent ON invocations(owner_id, cat_id, recorded_at);
CREATE TABLE IF NOT EXISTS visible_threads (
  scope_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  PRIMARY KEY (scope_id, thread_id)
) WITHOUT ROWID;
`;

/** Closed intervals, matching the Host contract. */
export interface UsageFilter {
  readonly sinceMs?: number;
  readonly untilMs?: number;
  readonly threadId?: string;
  readonly catId?: string;
  readonly model?: string;
}

export interface PageQuery extends UsageFilter {
  readonly limit: number;
  readonly offset: number;
}

export interface IndexCounts {
  readonly rows: number;
  readonly threads: number;
  readonly agents: number;
  readonly firstRecordedAt: number | null;
  readonly lastRecordedAt: number | null;
  readonly tokens: number;
  readonly exactCostUsd: number;
  readonly estimatedCostUsd: number;
  readonly unknownCostUsd: number;
}

export interface ThreadGroup {
  readonly key: string;
  readonly invocations: number;
  readonly agents: number;
  readonly tokens: number;
  readonly exactCostUsd: number;
  readonly estimatedCostUsd: number;
  readonly unknownCostUsd: number;
  readonly lastRecordedAt: number;
}

export interface AgentGroup {
  readonly key: string;
  readonly invocations: number;
  readonly threads: number;
  readonly tokens: number;
  readonly exactCostUsd: number;
  readonly estimatedCostUsd: number;
  readonly unknownCostUsd: number;
  readonly lastRecordedAt: number;
}

export interface UsageIndex {
  readonly file: string;
  /** Identity of this materialized database, bound into every checkpoint. */
  readonly indexId: string;
  upsert(ownerId: string, records: readonly UsageRecord[]): number;
  /** Owner-wide rows, used for backfill progress rather than presentation. */
  counts(ownerId: string): IndexCounts;
  /** Counts inside one request-owned visibility scope. */
  countsVisible(ownerId: string, scopeId: string): IndexCounts;
  totals(ownerId: string, scopeId: string, filter: UsageFilter): IndexCounts;
  listRows(
    ownerId: string,
    scopeId: string,
    query: PageQuery,
  ): { readonly items: readonly UsageRecord[]; readonly total: number };
  allRows(ownerId: string, scopeId: string, filter: UsageFilter, cap: number): readonly UsageRecord[];
  groupThreads(
    ownerId: string,
    scopeId: string,
    query: PageQuery,
  ): { readonly items: readonly ThreadGroup[]; readonly total: number };
  groupAgents(
    ownerId: string,
    scopeId: string,
    query: PageQuery,
  ): { readonly items: readonly AgentGroup[]; readonly total: number };
  /** Threads the owner has rows for; the caller revalidates them with the Host. */
  distinctThreads(ownerId: string): readonly string[];
  /**
   * Create one immutable authorization scope. Concurrent requests get different
   * ids, so one request can never widen another request's reads.
   */
  beginVisibilityScope(threadIds: readonly string[]): string;
  endVisibilityScope(scopeId: string): void;
  close(): void;
}

function toNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function toInteger(value: unknown, fallback = 0): number {
  const number = toNumber(value);
  return number === undefined ? fallback : Math.trunc(number);
}

function rowToRecord(row: Record<string, unknown>): UsageRecord {
  const usage: Record<string, number | boolean> = {};
  for (const [field, column] of TOKEN_COLUMNS) {
    const number = toNumber(row[column]);
    if (number !== undefined) usage[field] = number;
  }
  for (const [field, column] of BOOLEAN_COLUMNS) {
    const raw = row[column];
    if (raw === 0 || raw === 1) usage[field] = raw === 1;
  }
  const toolCounts: ToolCounts = {};
  for (const [field, column] of TOOL_COLUMNS) {
    const number = toNumber(row[column]);
    if (number !== undefined) toolCounts[field] = number;
  }
  const accountRef = row['account_ref'];
  return {
    invocationId: String(row['invocation_id']),
    threadId: String(row['thread_id']),
    catId: String(row['cat_id']),
    model: String(row['model']),
    provider: String(row['provider']),
    carrier: String(row['carrier']),
    accountRef: typeof accountRef === 'string' && accountRef.length > 0 ? accountRef : null,
    intent: String(row['intent']),
    status: String(row['status']),
    usage: usage as TokenUsage,
    toolCounts: Object.keys(toolCounts).length > 0 ? toolCounts : null,
    recordedAt: toInteger(row['recorded_at']),
  };
}

function insertValues(ownerId: string, record: UsageRecord, indexedAt: number): unknown[] {
  const values: unknown[] = [
    ownerId,
    record.invocationId,
    record.catId,
    record.threadId,
    record.model,
    record.provider,
    record.carrier,
    record.accountRef,
    record.intent,
    record.status,
  ];
  for (const [field] of TOKEN_COLUMNS) values.push(record.usage[field] ?? null);
  for (const [field] of BOOLEAN_COLUMNS) {
    const flag = record.usage[field];
    values.push(flag === undefined ? null : flag ? 1 : 0);
  }
  for (const [field] of TOOL_COLUMNS) values.push(record.toolCounts?.[field] ?? null);
  values.push(record.recordedAt, indexedAt);
  return values;
}

/**
 * The owner partition and one request-owned visible-thread scope are part of
 * every read. A scope id belongs to exactly one request, so concurrent reads
 * cannot overwrite each other's authorization set.
 */
function whereClause(
  ownerId: string,
  filter: UsageFilter,
  scopeId: string,
): { sql: string; params: unknown[] } {
  const clauses: string[] = [
    'owner_id = ?',
    'thread_id IN (SELECT thread_id FROM visible_threads WHERE scope_id = ?)',
  ];
  const params: unknown[] = [ownerId, scopeId];
  if (filter.sinceMs !== undefined) {
    clauses.push('recorded_at >= ?');
    params.push(filter.sinceMs);
  }
  if (filter.untilMs !== undefined) {
    clauses.push('recorded_at <= ?');
    params.push(filter.untilMs);
  }
  if (filter.threadId !== undefined) {
    clauses.push('thread_id = ?');
    params.push(filter.threadId);
  }
  if (filter.catId !== undefined) {
    clauses.push('cat_id = ?');
    params.push(filter.catId);
  }
  if (filter.model !== undefined) {
    clauses.push('model = ?');
    params.push(filter.model);
  }
  return { sql: `WHERE ${clauses.join(' AND ')}`, params };
}

const COST_COLUMNS_SQL = `
  COALESCE(SUM(CASE WHEN cost_estimated = 0 THEN cost_usd END), 0) AS exact_cost,
  COALESCE(SUM(CASE WHEN cost_estimated = 1 THEN cost_usd END), 0) AS estimated_cost,
  COALESCE(SUM(CASE WHEN cost_usd IS NOT NULL AND cost_estimated IS NULL THEN cost_usd END), 0) AS unknown_cost,
  COALESCE(SUM(total_tokens), 0) AS tokens`;

const COUNTS_COLUMNS_SQL = `
  COUNT(*) AS rows,
  COUNT(DISTINCT thread_id) AS threads,
  COUNT(DISTINCT cat_id) AS agents,
  MIN(recorded_at) AS first_at,
  MAX(recorded_at) AS last_at,
  ${COST_COLUMNS_SQL}`;

const THREAD_GROUPS_SQL = `
SELECT thread_id AS key,
  COUNT(*) AS invocations,
  COUNT(DISTINCT cat_id) AS agents,
  MAX(recorded_at) AS last_at,
  ${COST_COLUMNS_SQL}
FROM invocations`;

const AGENT_GROUPS_SQL = `
SELECT cat_id AS key,
  COUNT(*) AS invocations,
  COUNT(DISTINCT thread_id) AS threads,
  MAX(recorded_at) AS last_at,
  ${COST_COLUMNS_SQL}
FROM invocations`;

function countsFrom(row: Record<string, unknown>): IndexCounts {
  const first = toNumber(row['first_at']);
  const last = toNumber(row['last_at']);
  return {
    rows: toInteger(row['rows']),
    threads: toInteger(row['threads']),
    agents: toInteger(row['agents']),
    firstRecordedAt: first === undefined ? null : Math.trunc(first),
    lastRecordedAt: last === undefined ? null : Math.trunc(last),
    tokens: toInteger(row['tokens']),
    exactCostUsd: toNumber(row['exact_cost']) ?? 0,
    estimatedCostUsd: toNumber(row['estimated_cost']) ?? 0,
    unknownCostUsd: toNumber(row['unknown_cost']) ?? 0,
  };
}

function groupRows<T extends ThreadGroup | AgentGroup>(rows: readonly unknown[]): T[] {
  return rows.map((raw) => {
    const row = raw as Record<string, unknown>;
    return {
      key: String(row['key']),
      invocations: toInteger(row['invocations']),
      ...('agents' in row ? { agents: toInteger(row['agents']) } : { threads: toInteger(row['threads']) }),
      tokens: toInteger(row['tokens']),
      exactCostUsd: toNumber(row['exact_cost']) ?? 0,
      estimatedCostUsd: toNumber(row['estimated_cost']) ?? 0,
      unknownCostUsd: toNumber(row['unknown_cost']) ?? 0,
      lastRecordedAt: toInteger(row['last_at']),
    } as T;
  });
}

export function openUsageIndex(file: string): UsageIndex {
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  const statements = new Map<string, StatementSync>();
  let closed = false;

  const statement = (sql: string): StatementSync => {
    if (closed) throw new Error('usage index is closed');
    const cached = statements.get(sql);
    if (cached) return cached;
    const prepared = db.prepare(sql);
    statements.set(sql, prepared);
    return prepared;
  };
  const all = (sql: string, params: readonly unknown[] = []): Record<string, unknown>[] =>
    statement(sql).all(...params) as Record<string, unknown>[];
  const one = (sql: string, params: readonly unknown[] = []): Record<string, unknown> | undefined =>
    statement(sql).get(...params) as Record<string, unknown> | undefined;

  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA busy_timeout = 5000');
  const version = toInteger(one('PRAGMA user_version')?.['user_version']);
  if (version > SCHEMA_VERSION) throw new Error(`usage index schema ${version} is newer than ${SCHEMA_VERSION}`);
  if (version !== SCHEMA_VERSION) {
    db.exec(RESET_SQL);
    db.exec(SCHEMA_SQL);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  }
  // The visible scope is per request; a stale set must never authorize a read.
  db.exec('DELETE FROM visible_threads');
  const storedIndexId = one('SELECT value FROM meta WHERE key = ?', ['indexId'])?.['value'];
  const indexId: string =
    typeof storedIndexId === 'string' && storedIndexId.length > 0 ? storedIndexId : randomUUID();
  if (typeof storedIndexId !== 'string' || storedIndexId.length === 0) {
    statement('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run('indexId', indexId);
  }

  function upsert(ownerId: string, records: readonly UsageRecord[]): number {
    if (records.length === 0) return 0;
    const indexedAt = Date.now();
    const insert = statement(UPSERT_SQL);
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const record of records) insert.run(...insertValues(ownerId, record, indexedAt));
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // The commit failure is the error worth reporting.
      }
      throw error;
    }
    return records.length;
  }

  function counts(ownerId: string): IndexCounts {
    return countsFrom(one(`SELECT ${COUNTS_COLUMNS_SQL} FROM invocations WHERE owner_id = ?`, [ownerId]) ?? {});
  }

  function countsVisible(ownerId: string, scopeId: string): IndexCounts {
    const { sql, params } = whereClause(ownerId, {}, scopeId);
    return countsFrom(one(`SELECT ${COUNTS_COLUMNS_SQL} FROM invocations ${sql}`, params) ?? {});
  }

  function totals(ownerId: string, scopeId: string, filter: UsageFilter): IndexCounts {
    const { sql, params } = whereClause(ownerId, filter, scopeId);
    return countsFrom(one(`SELECT ${COUNTS_COLUMNS_SQL} FROM invocations ${sql}`, params) ?? {});
  }

  function listRows(
    ownerId: string,
    scopeId: string,
    query: PageQuery,
  ): { items: readonly UsageRecord[]; total: number } {
    const { sql, params } = whereClause(ownerId, query, scopeId);
    const total = toInteger(one(`SELECT COUNT(*) AS rows FROM invocations ${sql}`, params)?.['rows']);
    const rows = all(
      `SELECT * FROM invocations ${sql} ORDER BY recorded_at DESC, invocation_id DESC, cat_id DESC LIMIT ? OFFSET ?`,
      [...params, query.limit, query.offset],
    );
    return { items: rows.map(rowToRecord), total };
  }

  function allRows(
    ownerId: string,
    scopeId: string,
    filter: UsageFilter,
    cap: number,
  ): readonly UsageRecord[] {
    const { sql, params } = whereClause(ownerId, filter, scopeId);
    const rows = all(
      `SELECT * FROM invocations ${sql} ORDER BY recorded_at DESC, invocation_id DESC, cat_id DESC LIMIT ?`,
      [...params, cap],
    );
    return rows.map(rowToRecord);
  }

  function groupThreads(
    ownerId: string,
    scopeId: string,
    query: PageQuery,
  ): { items: readonly ThreadGroup[]; total: number } {
    const { sql, params } = whereClause(ownerId, query, scopeId);
    const total = toInteger(
      one(`SELECT COUNT(DISTINCT thread_id) AS rows FROM invocations ${sql}`, params)?.['rows'],
    );
    const rows = all(
      `${THREAD_GROUPS_SQL} ${sql} GROUP BY thread_id ORDER BY last_at DESC, key ASC LIMIT ? OFFSET ?`,
      [...params, query.limit, query.offset],
    );
    return { items: groupRows<ThreadGroup>(rows), total };
  }

  function groupAgents(
    ownerId: string,
    scopeId: string,
    query: PageQuery,
  ): { items: readonly AgentGroup[]; total: number } {
    const { sql, params } = whereClause(ownerId, query, scopeId);
    const total = toInteger(
      one(`SELECT COUNT(DISTINCT cat_id) AS rows FROM invocations ${sql}`, params)?.['rows'],
    );
    const rows = all(
      `${AGENT_GROUPS_SQL} ${sql} GROUP BY cat_id ORDER BY last_at DESC, key ASC LIMIT ? OFFSET ?`,
      [...params, query.limit, query.offset],
    );
    return { items: groupRows<AgentGroup>(rows), total };
  }

  function distinctThreads(ownerId: string): readonly string[] {
    return all('SELECT DISTINCT thread_id FROM invocations WHERE owner_id = ?', [ownerId])
      .map((row) => row['thread_id'])
      .filter((value): value is string => typeof value === 'string' && value.length > 0);
  }

  function beginVisibilityScope(threadIds: readonly string[]): string {
    const scopeId = randomUUID();
    const insert = statement('INSERT OR IGNORE INTO visible_threads (scope_id, thread_id) VALUES (?, ?)');
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const id of new Set(threadIds)) insert.run(scopeId, id);
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Keep the original failure.
      }
      throw error;
    }
    return scopeId;
  }

  function endVisibilityScope(scopeId: string): void {
    try {
      statement('DELETE FROM visible_threads WHERE scope_id = ?').run(scopeId);
    } catch {
      // Cleanup is best effort; only this request's rows are affected.
    }
  }

  function close(): void {
    if (closed) return;
    closed = true;
    statements.clear();
    db.close();
  }

  return {
    file,
    indexId,
    upsert,
    counts,
    countsVisible,
    totals,
    listRows,
    allRows,
    groupThreads,
    groupAgents,
    distinctThreads,
    beginVisibilityScope,
    endVisibilityScope,
    close,
  };
}
