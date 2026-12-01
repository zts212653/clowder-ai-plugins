import type {
  PluginInvocationUsageRow,
  PluginStorageHost,
  PluginUsageFilter,
  PluginUsageHost,
} from '@clowder-ai/plugin-sdk';
import { readUsageRecord } from './model.js';
import type { UsageIndex } from './store.js';

export const CHECKPOINT_KEY = 'usage-lens:checkpoint:v1';

/** The Host caps a page at 200 rows; asking for the cap minimizes round trips. */
const PAGE_SIZE = 200;

/** Rows can be indexed late; re-read a small tail on every incremental pass. */
const INCREMENTAL_OVERLAP_MS = 60 * 60 * 1000;

export interface BackfillCheckpoint {
  readonly version: 1;
  readonly phase: 'backfill' | 'incremental';
  readonly cursor?: string;
  readonly sinceMs?: number;
  readonly lastRecordedAt?: number;
  readonly completedAt?: number;
}

export type SyncState = 'ready' | 'partial' | 'unavailable' | 'error' | 'stopped';

export interface SyncResult {
  readonly state: SyncState;
  readonly pages: number;
  readonly rowsSeen: number;
  readonly rowsWritten: number;
  readonly hasMore: boolean;
  readonly rows: number;
  readonly error?: string;
}

export interface SyncOptions {
  /** Bound for one owner request: the next call resumes from the checkpoint. */
  readonly maxPages?: number;
  /** Drop the stored position and walk the history again. UPSERT keeps it idempotent. */
  readonly reset?: boolean;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
}

export interface SyncDeps {
  readonly usage: PluginUsageHost | undefined;
  readonly storage: PluginStorageHost;
  readonly index: UsageIndex;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** An unreadable checkpoint means "start over"; stale positions are worse than a re-read. */
export function parseCheckpoint(value: unknown): BackfillCheckpoint | null {
  if (!isRecord(value) || value['version'] !== 1) return null;
  const phase = value['phase'];
  if (phase !== 'backfill' && phase !== 'incremental') return null;
  return {
    version: 1,
    phase,
    ...(optionalString(value['cursor']) ? { cursor: optionalString(value['cursor'])! } : {}),
    ...(optionalNumber(value['sinceMs']) !== undefined ? { sinceMs: optionalNumber(value['sinceMs'])! } : {}),
    ...(optionalNumber(value['lastRecordedAt']) !== undefined
      ? { lastRecordedAt: optionalNumber(value['lastRecordedAt'])! }
      : {}),
    ...(optionalNumber(value['completedAt']) !== undefined
      ? { completedAt: optionalNumber(value['completedAt'])! }
      : {}),
  };
}

async function writeCheckpoint(
  storage: PluginStorageHost,
  checkpoint: BackfillCheckpoint,
): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const current = await storage.get(CHECKPOINT_KEY);
    const result = await storage.compareAndSet(CHECKPOINT_KEY, current?.revision ?? null, checkpoint);
    if (result.applied) return;
  }
  throw new Error('usage checkpoint write was not applied');
}

export async function readCheckpoint(storage: PluginStorageHost): Promise<BackfillCheckpoint | null> {
  const entry = await storage.get(CHECKPOINT_KEY);
  return parseCheckpoint(entry?.value);
}

/**
 * Continue one bounded backfill pass from `context.storage`, writing rows into
 * the SQLite index. Every page is committed before its cursor is checkpointed,
 * so an interrupted pass re-reads at most one page and the UPSERT key
 * (invocationId, catId) keeps that replay idempotent.
 */
export async function syncUsage(deps: SyncDeps, options: SyncOptions = {}): Promise<SyncResult> {
  const { usage, storage, index } = deps;
  const now = options.now ?? Date.now;
  const maxPages = Math.max(1, Math.min(50, options.maxPages ?? 5));
  const signal = options.signal;

  if (usage === undefined) {
    return { state: 'unavailable', pages: 0, rowsSeen: 0, rowsWritten: 0, hasMore: true, rows: index.counts().rows };
  }

  let checkpoint = await readCheckpoint(storage);
  if (options.reset === true) {
    checkpoint = { version: 1, phase: 'backfill' };
    await writeCheckpoint(storage, checkpoint);
  }

  const phase = checkpoint?.phase ?? 'backfill';
  const sinceMs =
    checkpoint?.sinceMs ??
    (phase === 'incremental'
      ? Math.max(0, (checkpoint?.lastRecordedAt ?? 0) - INCREMENTAL_OVERLAP_MS)
      : 0);
  let cursor = checkpoint?.cursor;
  let lastRecordedAt = checkpoint?.lastRecordedAt;
  let pages = 0;
  let rowsSeen = 0;
  let rowsWritten = 0;

  for (;;) {
    if (signal?.aborted === true) {
      return { state: 'stopped', pages, rowsSeen, rowsWritten, hasMore: true, rows: index.counts().rows };
    }
    if (pages >= maxPages) {
      await writeCheckpoint(storage, {
        version: 1,
        phase,
        cursor,
        sinceMs,
        ...(lastRecordedAt !== undefined ? { lastRecordedAt } : {}),
      });
      return { state: 'partial', pages, rowsSeen, rowsWritten, hasMore: true, rows: index.counts().rows };
    }

    const filter: PluginUsageFilter = {
      sinceMs,
      limit: PAGE_SIZE,
      ...(cursor !== undefined ? { cursor } : {}),
    };
    let page: { readonly items: readonly PluginInvocationUsageRow[]; readonly nextCursor?: string };
    try {
      page = await usage.listInvocations(filter);
    } catch {
      return {
        state: 'error',
        pages,
        rowsSeen,
        rowsWritten,
        hasMore: true,
        rows: index.counts().rows,
        error: 'host-usage-read-failed',
      };
    }
    pages += 1;

    const records = page.items
      .map(readUsageRecord)
      .filter((record): record is NonNullable<typeof record> => record !== null);
    if (records.length > 0) {
      rowsWritten += index.upsert(records);
      rowsSeen += page.items.length;
      for (const record of records) {
        if (lastRecordedAt === undefined || record.recordedAt > lastRecordedAt) {
          lastRecordedAt = record.recordedAt;
        }
      }
    } else {
      rowsSeen += page.items.length;
    }

    const nextCursor = optionalString(page.nextCursor);
    if (nextCursor !== undefined) {
      // The contract explicitly allows an empty page with a cursor: keep walking.
      cursor = nextCursor;
      await writeCheckpoint(storage, {
        version: 1,
        phase,
        cursor,
        sinceMs,
        ...(lastRecordedAt !== undefined ? { lastRecordedAt } : {}),
      });
      continue;
    }

    await writeCheckpoint(storage, {
      version: 1,
      phase: 'incremental',
      sinceMs: Math.max(0, (lastRecordedAt ?? 0) - INCREMENTAL_OVERLAP_MS),
      ...(lastRecordedAt !== undefined ? { lastRecordedAt } : {}),
      completedAt: now(),
    });
    return {
      state: 'ready',
      pages,
      rowsSeen,
      rowsWritten,
      hasMore: false,
      rows: index.counts().rows,
    };
  }
}
