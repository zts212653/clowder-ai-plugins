import { threadRecallDocumentGuard } from '../message-search/thread-recall-read-boundary.js';
import { createHash } from 'node:crypto';
import type { MemoryThreadOverview, MemoryThreadOverviewPort } from '@clowder-ai/plugin-memory-contract/cue';
import type Database from 'better-sqlite3';
import { overviewSourceIds } from './luna.js';

type EvidenceRow = {
  title: string;
  summary: string | null;
  directoryLine: string | null;
  revision: string | null;
  provider: string | null;
};
type DirectoryCoverage = 'overview' | 'legacy' | 'missing';
export interface ThreadDirectory {
  entries: Array<{ threadId: string; revision: string; line: string; coverage: DirectoryCoverage }>;
  coverage: Record<DirectoryCoverage | 'readable', number>;
}
const revision = (summary: string) => createHash('sha256').update(summary).digest('hex');

export type ThreadOverviewSources = Pick<
  MemoryThreadOverviewPort,
  'listReadableThreads' | 'readThread' | 'readRecentMessages' | 'hasReadableSources'
>;

export function createThreadOverviewRepository(db: Database.Database, owner: string, source: ThreadOverviewSources) {
  const view = db.prepare<[string, string, string], EvidenceRow>(`
    SELECT d.title,d.summary,s.directory_line AS directoryLine,s.summary_revision AS revision,s.provider_identity AS provider
    FROM evidence_docs d LEFT JOIN thread_curation_state s ON s.thread_id=? AND s.owner_user_id=?
    WHERE d.anchor=? AND d.kind='thread'${threadRecallDocumentGuard(db, 'd.anchor')}
  `);
  const historical = db.prepare<[string, string]>(`
    SELECT 1 FROM summary_segments WHERE thread_id=? AND summary=?
    AND prompt_version IN ('f321-luna-v1','f321-luna-overview-v2','f321-luna-overview-v3') LIMIT 1
  `);
  const fenced = db.prepare<[string]>(`
    SELECT 1 FROM message_recall_index_suppressions WHERE doc_anchor=? AND state='prepared' LIMIT 1
  `);
  const row = (threadId: string) => view.get(threadId, owner, 'thread-' + threadId);
  const safe = (threadId: string) => !fenced.get('thread-' + threadId);
  const committed = (threadId: string, value: EvidenceRow | undefined) => {
    if (!value?.summary) return false;
    return (
      (value.provider !== null && value.provider !== 'initializing' && value.revision === revision(value.summary)) ||
      Boolean(historical.get(threadId, value.summary))
    );
  };

  return {
    async directory(excludeThreadId: string, signal: AbortSignal): Promise<ThreadDirectory> {
      const entries: ThreadDirectory['entries'] = [];
      const coverage = { readable: 0, overview: 0, legacy: 0, missing: 0 };
      const threads = await source.listReadableThreads();
      for (const { threadId, title } of [...threads].sort((first, second) =>
        first.threadId.localeCompare(second.threadId),
      )) {
        signal.throwIfAborted();
        if (threadId === excludeThreadId) continue;
        coverage.readable++;
        const value = row(threadId);
        const ids = overviewSourceIds(value?.summary ?? null, threadId);
        const hasOverview = Boolean(
          safe(threadId) &&
            ids.length &&
            committed(threadId, value) &&
            (await source.hasReadableSources({ threadId, messageIds: ids })) &&
            safe(threadId) &&
            row(threadId)?.summary === value?.summary,
        );
        const kind = hasOverview ? 'overview' : value?.summary ? 'legacy' : 'missing';
        coverage[kind]++;
        let preview = '';
        if (!hasOverview && value?.summary && safe(threadId)) {
          const recent = await source.readRecentMessages({ threadId });
          if (recent.allCurationReadable && recent.rows.every(({ consumerReadable }) => consumerReadable)) {
            const original = recent.rows.map(({ speaker, text }) => `[${speaker}] ${text}`).join('\n');
            const prefix = value.summary.endsWith('...') ? value.summary.slice(0, -3) : value.summary;
            if (original.startsWith(prefix) && safe(threadId)) preview = prefix.replace(/\s+/g, ' ').slice(0, 80);
          }
        }
        signal.throwIfAborted();
        entries.push({
          threadId,
          revision: revision(hasOverview ? (value?.summary ?? '') : title),
          coverage: kind,
          line: hasOverview
            ? value?.directoryLine || value?.title || title || threadId
            : [title || threadId, preview].filter(Boolean).join('：'),
        });
      }
      return { entries, coverage };
    },

    async read(threadId: string, signal: AbortSignal): Promise<MemoryThreadOverview | null> {
      signal.throwIfAborted();
      const thread = await source.readThread({ threadId });
      if (!thread || thread.threadId !== threadId || !safe(threadId)) return null;
      const value = row(threadId);
      const ids = overviewSourceIds(value?.summary ?? null, threadId);
      if (value?.summary && ids.length && committed(threadId, value)) {
        if (!(await source.hasReadableSources({ threadId, messageIds: ids }))) return null;
        signal.throwIfAborted();
        if (!safe(threadId) || row(threadId)?.summary !== value.summary) return null;
        return {
          threadId,
          title: value.title,
          summary: value.summary,
          revision: revision(value.summary),
          directoryLine: value.directoryLine ?? value.title,
          sources: ids.map((messageId) => ({ threadId, messageId })),
          legacy: false,
        };
      }

      const { rows } = await source.readRecentMessages({ threadId });
      const readable = rows.filter(({ consumerReadable }) => consumerReadable);
      signal.throwIfAborted();
      if (!readable.length || !safe(threadId)) return null;
      const summary = readable.map(({ messageId, text }) => `${text} （来源：${threadId}#${messageId}）`).join('\n');
      return {
        threadId,
        title: thread.title || value?.title || threadId,
        summary,
        revision: revision(summary),
        directoryLine: thread.title || value?.title || threadId,
        sources: readable.map(({ messageId }) => ({ threadId, messageId })),
        legacy: true,
      };
    },
  };
}
