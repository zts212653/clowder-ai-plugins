import type { MemoryMessageNavigationPort } from '@clowder-ai/plugin-memory-contract/search';
import type { PluginThreadHost, PluginThreadTimelineRequest } from '@clowder-ai/plugin-sdk';
import { answerSourceParts } from './answer-source-parts.js';
import { projectPublishedContent } from './published-content-revision.js';

const CONTEXT_LIMIT = 20_000;

/** Adapt neutral, current timeline facts to the Worker's existing exact navigation pipeline. */
export function createTimelineNavigationSource(
  threads: Pick<PluginThreadHost, 'history' | 'scopedTimeline'> | undefined,
): MemoryMessageNavigationPort | undefined {
  if (!threads?.scopedTimeline || !threads.history) return undefined;
  const history = threads.history.bind(threads);
  const read = async (threadId: string, selection?: PluginThreadTimelineRequest['selection']) => {
    const row = await history(threadId, { kind: 'timeline', selection });
    if (row.kind !== 'timeline') throw new Error('Host timeline scope unavailable');
    return row;
  };
  return {
    async admitNavigationThread({ threadId }) {
      return { status: (await read(threadId)).access };
    },
    async projectNavigationMessage({ threadId, messageId, includeBody }) {
      const row = await read(threadId, { kind: 'exact', messageIds: [messageId] });
      if (row.access === 'forbidden') return null;
      const live = row.messages[0];
      if (live?.threadId !== threadId || live.messageId !== messageId || !Number.isFinite(live.timestamp)) return null;
      const { revision: contentRevision } = projectPublishedContent(live);
      if (!includeBody) return { contentRevision };
      const text = answerSourceParts(live).map(({ text }) => text).join('\n\n');
      return {
        contentRevision,
        message: {
          threadId,
          messageId,
          content: text.slice(0, CONTEXT_LIMIT),
          ...live.attribution,
          timestamp: live.timestamp,
          contentRevision,
          truncated: text.length > CONTEXT_LIMIT,
        },
      };
    },
    async listNavigationFollowers({ threadId, messageId, limit }) {
      const row = await read(threadId, { kind: 'following', afterMessageId: messageId, limit });
      return row.access === 'forbidden' ? [] : row.messages.flatMap((live) =>
        live?.threadId === threadId && live.messageId !== messageId ? [live.messageId] : []);
    },
  };
}
