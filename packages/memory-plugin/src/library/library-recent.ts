import { threadRecallDocumentGuard } from '../message-search/thread-recall-read-boundary.js';
import {
  type LibraryReadDispatch,
  type LibraryRecentResult,
  libraryRecentSinceToIso,
} from '@clowder-ai/plugin-memory-contract/library';
import type { PluginThreadHost } from '@clowder-ai/plugin-sdk';
import type Database from 'better-sqlite3';
import {
  type IndexedMount, type IndexedRow, indexedCollectionPredicate, indexedRowFields, indexedThreadId as threadId,
  projectIndexedRow, withIndexedLibrary,
} from './indexed-library-read.js';

type RecentInput = Extract<LibraryReadDispatch, { operation: 'library.recent' }>['input'];
type RecentItem = LibraryRecentResult['items'][number];
const scopeKinds = {
  docs: ['feature', 'decision', 'architecture', 'lesson', 'plan', 'phase', 'research', 'spec', 'adr'],
  threads: ['discussion', 'thread', 'thread-digest', 'session'],
  memory: ['memory', 'session-digest', 'reflection', 'diary'],
};

const newest = (a: RecentItem, b: RecentItem) => a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0;
const counts = (items: readonly RecentItem[]) => {
  const totals = new Map<string, number>();
  for (const item of items) totals.set(item.source, (totals.get(item.source) ?? 0) + 1);
  return totals;
};

type ThreadReader = Pick<PluginThreadHost, 'list' | 'invocationBinding'>;
async function candidateThreads(threads: ThreadReader | undefined, ids: Iterable<string>) {
  const candidates = [...new Set(ids)].filter((id) => id.length && id.length <= 500 && id === id.trim());
  const visible = new Map<string, string | undefined>();
  if (!threads) return visible;
  for (let offset = 0; offset < candidates.length; offset += 250) {
    const found = await threads.list({ threadIds: candidates.slice(offset, offset + 250) });
    for (const { id, createdBy } of found) visible.set(id, createdBy);
  }
  return visible;
}

type Trajectory = {
  rowid: number;
  trajectory_id: string;
  invocation_id: string;
  thread_id: string;
  task_context: string | null;
  cat_id: string;
  created_at: number;
  output_verified: number;
  files_read_json: string | null;
  files_modified_json: string | null;
};
const arrayCount = (value: string | null) => {
  try {
    const parsed: unknown = JSON.parse(value || '[]');
    return Array.isArray(parsed) ? parsed.length : 0;
  } catch {
    return 0;
  }
};

export async function readLibraryRecent(
  mounts: readonly IndexedMount[],
  input: RecentInput,
  options: { db?: Database.Database; threads?: ThreadReader; owner: string; assertCurrent(): Promise<void> },
): Promise<LibraryRecentResult> {
  const cutoff = libraryRecentSinceToIso(input.since ?? '7d');
  const limit = input.limit ?? 20;
  const { scope, kinds, verified } = input;
  if (scope === 'trajectories') {
    const items: RecentItem[] = [];
    const since = Date.parse(cutoff);
    const filter = `created_at>=? ${verified === undefined ? '' : 'AND output_verified=?'}`;
    const parameters = verified === undefined ? [since] : [since, Number(verified)];
    for (const mount of mounts) {
      const ids = withIndexedLibrary(mount, (db) => {
        if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='task_trajectories'").get()) return [];
        return db.prepare<number[], string>(`SELECT DISTINCT thread_id FROM task_trajectories WHERE ${filter}`)
          .pluck().all(...parameters);
      }, options.db) ?? [];
      if (!ids.length) continue;
      const threads = await candidateThreads(options.threads, ids);
      const admitted = [...threads].flatMap(([id, creator]) =>
        creator === options.owner || (creator === 'system' && options.threads?.invocationBinding) ? [id] : []);
      if (!admitted.length) continue;
      const threadSet = JSON.stringify(admitted);
      const slice: RecentItem[] = [];
      let after: Trajectory | undefined;
      while (slice.length < limit) {
        const timestamp = after?.created_at ?? null;
        const rows = withIndexedLibrary(mount, (db) => db.prepare<Array<string | number | null>, Trajectory>(`
          SELECT rowid,trajectory_id,invocation_id,thread_id,task_context,cat_id,created_at,output_verified,files_read_json,files_modified_json
          FROM task_trajectories WHERE ${filter} AND thread_id IN (SELECT value FROM json_each(?))
          AND (? IS NULL OR created_at < ? OR (created_at=? AND rowid<?))
          ORDER BY created_at DESC,rowid DESC LIMIT ?
        `).all(...parameters, threadSet, timestamp, timestamp, timestamp, after?.rowid ?? 0, limit), options.db) ?? [];
        for (const row of rows) {
          if (threads.get(row.thread_id) === 'system') {
            const binding = await options.threads?.invocationBinding?.(row.invocation_id);
            if (binding?.kind !== 'owned' || binding.threadId !== row.thread_id) continue;
          }
          slice.push({
            anchor: row.trajectory_id, title: row.task_context ?? `Trajectory by ${row.cat_id}`, kind: 'trajectory',
            updatedAt: new Date(row.created_at).toISOString(), source: row.cat_id,
            filesRead: arrayCount(row.files_read_json), filesModified: arrayCount(row.files_modified_json),
            verified: row.output_verified === 1,
          });
          if (slice.length === limit) break;
        }
        await options.assertCurrent();
        if (rows.length < limit) break;
        after = rows.at(-1);
      }
      items.push(...slice);
    }
    return { items: items.sort(newest).slice(0, limit) };
  }

  const scoped = scope && scope !== 'all' ? scopeKinds[scope] : undefined;
  const effective = kinds?.length ? kinds.filter((kind) => !scoped || scoped.includes(kind)) : scoped;
  if (effective && !effective.length && kinds?.length && scoped) {
    const suggested = Object.entries(scopeKinds).find(([, members]) => kinds.some((kind) => members.includes(kind)))?.[0] ?? 'all';
    return { items: [], nudge: `The requested kinds [${kinds.join(', ')}] are not within scope="${scope}". Try scope="${suggested}" instead.` };
  }

  type Document = IndexedRow & { updated_at: string };
  const filters = `updated_at>=? AND anchor NOT LIKE 'distilled:%' ${effective?.length ? 'AND kind IN (SELECT value FROM json_each(?))' : ''}`;
  const filtersArgs = effective?.length ? [cutoff, JSON.stringify(effective)] : [cutoff];
  const recent: RecentItem[] = [];
  for (const mount of mounts) {
    const id = mount.manifest.id;
    const collectionFilter = indexedCollectionPredicate(mount);
    const threadRows = !effective || effective.includes('thread')
      ? withIndexedLibrary(mount, (db) => db.prepare<string[], { anchor: string }>(
        `SELECT anchor FROM evidence_docs WHERE kind='thread' AND ${filters} AND ${collectionFilter}`,
      ).all(...filtersArgs, id), options.db) ?? []
      : [];
    const visible = await candidateThreads(options.threads, threadRows.flatMap(({ anchor }) => threadId(anchor) ?? []));
    const allowed = threadRows.filter(({ anchor }) => {
      const thread = threadId(anchor);
      return thread !== undefined && (visible.get(thread) === options.owner || visible.get(thread) === 'system');
    }).map(({ anchor }) => anchor);
    const rows = withIndexedLibrary(mount, (db) => db.prepare<Array<string | number>, Document>(`
      SELECT ${indexedRowFields},updated_at FROM evidence_docs WHERE ${filters} AND ${collectionFilter}
      AND (kind!='thread' OR anchor IN (SELECT value FROM json_each(?)))${threadRecallDocumentGuard(db, 'evidence_docs.anchor')}
      ORDER BY updated_at DESC LIMIT ?
    `).all(...filtersArgs, id, JSON.stringify(allowed), limit), options.db) ?? [];
    for (const row of rows) {
      const { readRef } = projectIndexedRow(mount, row);
      const target = row.kind === 'thread' && threadId(row.anchor);
      const current = input.currentThreadId?.trim();
      recent.push({
        anchor: row.anchor, title: row.title, kind: row.kind, updatedAt: row.updated_at, source: id,
        ...(readRef ? { readRef } : {}),
        ...(target && current && target !== current ? {
          suggestedAction: { type: 'cross_post', threadId: target, source: 'list_recent',
            reason: 'Recent item is another thread; dispatch relevant findings back to that thread.' },
        } : {}),
      });
    }
    await options.assertCurrent();
  }

  recent.sort(newest);
  const first = new Map<string, RecentItem>();
  for (const row of recent) if (!first.has(row.source)) first.set(row.source, row);
  const guaranteed = [...first.values()].slice(0, limit);
  const chosen = new Set(guaranteed);
  const items = [...guaranteed, ...recent.filter((row) => !chosen.has(row)).slice(0, limit - guaranteed.length)].sort(newest);
  const available = counts(recent);
  const groups = [...counts(items)].map(([key, count]) => ({
    key, type: 'collection' as const, label: mounts.find(({ manifest }) => manifest.id === key)?.manifest.displayName ?? key,
    count, available: available.get(key) ?? count,
  })).sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
  return { items, ...(groups.length > 1 ? { groups } : {}) };
}
