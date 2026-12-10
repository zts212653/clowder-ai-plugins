import type { MessagePassageCandidate } from '@clowder-ai/plugin-memory-contract/search';
import type { PluginActionContext, PluginThreadHost, PluginThreadTimelineRequest } from '@clowder-ai/plugin-sdk';
import type { MemoryHostPorts } from '../host-port.js';
import { answerSourceParts } from './answer-source-parts.js';
import { messageSearchMatchEvidence } from './message-search-match-evidence.js';
import { projectMessageSearchHighlights, projectMessageSearchSnippet } from './message-search-snippet.js';
import { projectPublishedContent } from './published-content-revision.js';

type Reader = Required<Pick<MemoryHostPorts['memorySource'], 'admitMessageSearch' | 'projectMessageSearchCandidates'>> &
  Pick<MemoryHostPorts['memorySource'], 'assertCurrent'>;

/** Compose message search in the plugin from the kernel's ordinary transcript reader. */
export function createOwnedMessageSearchSource(
  threads: Pick<PluginThreadHost, 'list' | 'history' | 'scopedTimeline'> | undefined,
  ownerUserId: string | undefined,
): ((caller: PluginActionContext | undefined) => Reader) | undefined {
  if (!ownerUserId || !threads?.scopedTimeline || !threads.history) return undefined;
  const history = threads.history.bind(threads);
  return (caller) => {
    if (!caller?.userId) throw new Error('message_search_access_denied');
    const assertCurrent = () => caller.assertCurrent();
    const excludedSource = caller.originTriggerMessageId
      ? { threadId: caller.threadId, messageId: caller.originTriggerMessageId }
      : undefined;
    let admitted: Set<string> | undefined;
    const timeline = async (threadId: string, selection?: PluginThreadTimelineRequest['selection']) => {
      const result = await history(threadId, { kind: 'timeline', selection });
      if (result.kind !== 'timeline') throw new Error('Scoped transcript is unavailable');
      return result;
    };

    return {
      assertCurrent,
      async admitMessageSearch({ threadId }) {
        await assertCurrent();
        const ids = new Set<string>();
        if (threadId) {
          if ((await timeline(threadId)).access === 'forbidden') throw new Error('message_search_access_denied');
          ids.add(threadId);
        } else {
          const limit = 50;
          let before: { lastActiveAt: number; id: string } | undefined;
          for (;;) {
            await assertCurrent();
            const rows = await threads.list({ limit, before });
            for (const { id } of rows) ids.add(id);
            const last = rows.at(-1);
            if (!last || rows.length < limit) break;
            if (before?.id === last.id && before.lastActiveAt === last.lastActiveAt)
              throw new Error('Thread directory cursor did not advance');
            before = { id: last.id, lastActiveAt: last.lastActiveAt };
          }
        }
        await assertCurrent();
        admitted = ids;
        return { threadIds: [...ids], excludedSource };
      },
      async projectMessageSearchCandidates({ query, candidates }) {
        await assertCurrent();
        const byThread = new Map<string, MessagePassageCandidate[]>();
        for (const candidate of candidates) {
          const { threadId, messageId } = candidate;
          if (
            !admitted?.has(threadId) ||
            (excludedSource?.threadId === threadId && excludedSource.messageId === messageId)
          )
            continue;
          const batch = byThread.get(threadId) ?? [];
          batch.push(candidate);
          byThread.set(threadId, batch);
        }
        const permitted = await Promise.all(
          [...byThread].map(async ([threadId, batch]) => {
            const row = await timeline(threadId, {
              kind: 'exact',
              messageIds: [...new Set(batch.map(({ messageId }) => messageId))],
            });
            return [threadId, row] as const;
          }),
        );
        await assertCurrent();
        const visible = new Map(permitted);
        return candidates.map((candidate) => {
          const { threadId, messageId, match, suppressThreadTitle } = candidate;
          if (excludedSource?.threadId === threadId && excludedSource.messageId === messageId) return null;
          const row = visible.get(threadId);
          if (row?.access !== 'allowed') return null;
          const live = row.messages.find(
            (message) => message?.threadId === threadId && message.messageId === messageId,
          );
          if (!live) return null;
          const { content, revision: contentRevision } = projectPublishedContent(live);
          if (candidate.content !== content) return null;
          const original = answerSourceParts(live)
            .map(({ text }) => text)
            .join('\n\n');
          const term = query.trim().toLocaleLowerCase();
          const useBody =
            original.trim() &&
            (original.toLocaleLowerCase().includes(term) || !content.toLocaleLowerCase().includes(term));
          const snippet = projectMessageSearchSnippet(
            useBody ? original : content,
            useBody && original === live.content ? 'body' : 'attachment-text',
            query,
          );
          return {
            threadId,
            messageId,
            contentRevision,
            candidate,
            result: {
              readRef: { kind: 'message' as const, threadId, messageId, expectedRevision: contentRevision },
              threadId,
              messageId,
              contentRevision,
              threadTitle: suppressThreadTitle ? '原对话 (' + threadId + ')' : (row.threadTitle ?? threadId),
              timestamp: live.timestamp,
              timelineOrderAt: live.timelineOrderAt,
              ...live.attribution,
              publiclyQuotable: live.publiclyQuotable,
              snippet,
              highlights: projectMessageSearchHighlights(snippet.text, query),
              match,
              matchEvidence: messageSearchMatchEvidence(query, content, match),
            },
          };
        });
      },
    };
  };
}
