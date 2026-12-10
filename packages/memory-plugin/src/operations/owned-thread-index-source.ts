import type { PluginThreadHost, PluginThreadSummary } from '@clowder-ai/plugin-sdk';

type SourceThreads = Pick<PluginThreadHost, 'list' | 'readMessages' | 'getCats'>;
const pageSize = 50;

import type { OwnerThreadIndexMessage, ThreadIndexHead } from './owned-thread-index-refresh.js';

async function listThreadDirectory(threads: SourceThreads, includeStoredContext?: true) {
  const rows: PluginThreadSummary[] = [];
  let before: { id: string; lastActiveAt: number } | undefined;
  for (;;) {
    const page = await threads.list({
      limit: pageSize,
      ...(before ? { before } : {}),
      ...(includeStoredContext ? { includeStoredContext } : {}),
    });
    rows.push(...page);
    const last = page.at(-1);
    if (!last || page.length < pageSize) return rows;
    before = { id: last.id, lastActiveAt: last.lastActiveAt };
  }
}
/** Uses the owner's canonical Host directory and exact message reads. */
export function createOwnedThreadIndexSource(threads: SourceThreads, ownerUserId: string) {
  function project(thread: PluginThreadSummary): ThreadIndexHead | null {
    if (thread.projectRef?.startsWith('games/')) return null;
    if (thread.createdBy === 'system') {
      return {
        id: thread.id,
        title: thread.title,
        lastActiveAt: thread.lastActiveAt,
        publicFeatureRefs: thread.featureRefs,
        metadataOnly: true,
        participants: [],
      } as const;
    }
    if (thread.createdBy !== ownerUserId) return null;
    const stored = thread.storedContext;
    if (!stored) throw new Error('Owner thread stored context unavailable');
    return {
      id: thread.id,
      title: thread.title,
      lastActiveAt: thread.lastActiveAt,
      participants: stored.participants,
      backlogItemId: stored.backlogItemId,
      storedSummary: stored.summary,
    };
  }

  return {
    async list(threadId?: string) {
      const result = new Map<string, ThreadIndexHead>();
      const rows = threadId
        ? await threads.list({ threadIds: [threadId], includeStoredContext: true })
        : await listThreadDirectory(threads, true);
      for (const row of rows) {
        const thread = project(row);
        if (!thread || result.has(thread.id)) continue;
        if (thread.metadataOnly) {
          const cats = await threads.getCats(thread.id);
          result.set(thread.id, { ...thread, participants: cats.participants.map(({ catId }) => catId) });
        } else {
          result.set(thread.id, thread);
        }
      }
      return [...result.values()];
    },
    async excludedThreadIds() {
      return (await listThreadDirectory(threads)).flatMap((row) =>
        row.projectRef?.startsWith('games/') ? [row.id] : [],
      );
    },
    async has(id: string) {
      const [live] = await threads.list({ threadIds: [id], includeStoredContext: true });
      return Boolean(live && !live.projectRef?.startsWith('games/'));
    },
    async messages(id: string, limit: number) {
      const result: OwnerThreadIndexMessage[] = [];
      let before: { id: string; timestamp: number } | undefined;
      let remaining = limit;
      while (remaining > 0) {
        const size = Math.min(500, remaining);
        const page = await threads.readMessages(id, {
          limit: size,
          ...(before ? { before } : {}),
          includeStoredContent: true,
        });
        result.unshift(
          ...page.map((row) => {
            if (!row.storedContent) throw new Error('Owner thread stored message unavailable');
            return { ...row.storedContent, id: row.id, content: row.content };
          }),
        );
        const oldest = page[0];
        if (!oldest || page.length < size) break;
        before = { id: oldest.id, timestamp: oldest.timestamp };
        remaining -= page.length;
      }
      return result;
    },
  };
}
