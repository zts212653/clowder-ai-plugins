import type { MemoryThreadOverviewPort } from '@clowder-ai/plugin-memory-contract/cue';
import type { PluginThreadHost } from '@clowder-ai/plugin-sdk';
import { projectPublishedContent } from '../message-search/published-content-revision.js';
import { createCurationHistory } from './history-source.js';
import type { ThreadOverviewSources } from './thread-overview-repository.js';

export function createThreadOverviewSources(
  threads: Pick<PluginThreadHost, 'get' | 'list' | 'readMessages'> & Required<Pick<PluginThreadHost, 'history'>>,
  ownerUserId: string,
): ThreadOverviewSources {
  const { listThreads, readThread } = createCurationHistory(threads, ownerUserId);
  async function readOriginal(threadId: string, messageId: string) {
    const result = await threads.history(threadId, { kind: 'inspect', messageId });
    return result.kind === 'inspect' ? result.message : null;
  }

  return {
    async listReadableThreads() {
      return (await listThreads()).flatMap((thread) =>
        thread.systemKind ? [] : [{ threadId: thread.id, title: thread.title }],
      );
    },
    async readThread(input) {
      const thread = await readThread(input);
      return thread && !thread.systemKind ? { threadId: thread.id, title: thread.title } : null;
    },
    async hasReadableSources({ threadId, messageIds }) {
      return (await Promise.all(messageIds.map((id) => readOriginal(threadId, id)))).every(Boolean);
    },
    async readRecentMessages({ threadId }) {
      // Preserve the newest 100 timeline positions before applying the older overview's public-body filter.
      const positions = await threads.readMessages(threadId, { limit: 100 });
      const rows: Awaited<ReturnType<MemoryThreadOverviewPort['readRecentMessages']>>['rows'][number][] = [];
      for (let offset = 0; offset < positions.length; offset += 8) {
        const messages = await Promise.all(
          positions.slice(offset, offset + 8).map(({ id }) => readOriginal(threadId, id)),
        );
        rows.push(
          ...messages.flatMap((message) =>
            message
              ? [
                  {
                    messageId: message.id,
                    speaker: message.catId ?? 'user',
                    text: projectPublishedContent({
                      content: message.content,
                      contentBlocks: message.contentBlocks,
                    }).content,
                    consumerReadable: true,
                  },
                ]
              : [],
          ),
        );
      }
      return { allCurationReadable: rows.length === positions.length, rows };
    },
  };
}
