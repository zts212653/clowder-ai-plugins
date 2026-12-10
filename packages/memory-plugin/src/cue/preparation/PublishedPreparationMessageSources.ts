import type { MessageNavigationAdmission, MessageNavigationRead } from '@clowder-ai/plugin-memory-contract/search';
import type { PluginMessagingHost, PluginThreadHost } from '@clowder-ai/plugin-sdk';
import type Database from 'better-sqlite3';
import type { MemoryHostPorts } from '../../host-port.js';
import { canonicalAnswerSourceReader } from '../../message-search/answer-published-source.js';
import { answerSourceParts } from '../../message-search/answer-source-parts.js';
import { PreparationMessageSources, type PreparationMessageEvidence } from './PreparationMessageSources.js';
import type { WorkPreparationRecord } from './WorkPreparationOpportunityStore.js';

const maxThreadCandidates = 250;
const sourceLength = 20_000;
type Binding = Pick<WorkPreparationRecord, 'scope' | 'sourceMessageId'>;

/** Exact published reads retain cross-thread evidence without widening the trigger's timeline grant. */
export function createPublishedPreparationMessageSources(
  db: Database.Database,
  threads: Pick<PluginThreadHost, 'list'>,
  messaging: Pick<PluginMessagingHost, 'readPublished'>,
  assertCurrent: () => Promise<void>,
  embedding: MemoryHostPorts['memoryEmbedding'],
  decisionRoot?: string,
): PreparationMessageEvidence | undefined {
  if (!messaging.readPublished) return undefined;
  const readPublished = messaging.readPublished.bind(messaging);
  const indexedThreads = db.prepare<[], string>(
    "SELECT substr(anchor,8) FROM evidence_docs WHERE kind='thread' AND anchor GLOB 'thread-*' AND length(anchor) BETWEEN 8 AND 263",
  ).pluck();

  function readFor(binding: Binding, signal: AbortSignal) {
    const read = canonicalAnswerSourceReader(db, readPublished, signal);
    return async (ref: { threadId: string; messageId: string }) => {
      if (ref.threadId === binding.scope.threadId && ref.messageId === binding.sourceMessageId) return null;
      const current = await read(ref);
      return current?.message.userId === binding.scope.ownerUserId ? current : null;
    };
  }

  function navigationFor(read: ReturnType<typeof readFor>) {
    return async (ref: MessageNavigationRead): Promise<MessageNavigationAdmission | null> => {
      const current = await read(ref);
      if (!current) return null;
      const { message, revision } = current;
      const { threadId, messageId } = ref;
      const body = answerSourceParts(message).map(({ text }) => text).join('\n\n');
      return {
        status: 'available', target: { threadId, messageId, contentRevision: revision },
        updated: ref.contentRevision !== revision,
        message: {
          threadId, messageId, content: body.slice(0, sourceLength), ...message.publication.attribution,
          timestamp: message.timestamp, contentRevision: revision, truncated: body.length > sourceLength,
        },
        following: [],
      };
    };
  }

  return {
    discoverySource({ query, signal, binding }) {
      const read = readFor(binding, signal);
      const adapter = new PreparationMessageSources(db, {
        assertCurrent,
        async admitMessageSearch({ threadId }) {
          const ids = threadId ? [threadId] : indexedThreads.all();
          const threadIds: string[] = [];
          for (let at = 0; at < ids.length; at += maxThreadCandidates) {
            signal.throwIfAborted();
            const candidates = ids.slice(at, at + maxThreadCandidates);
            const visible = await threads.list({ threadIds: candidates });
            threadIds.push(...visible.map(({ id }) => id));
          }
          signal.throwIfAborted();
          return { threadIds, excludedSource: { threadId: binding.scope.threadId, messageId: binding.sourceMessageId } };
        },
        async projectMessageSearchCandidates({ candidates }) {
          return Promise.all(candidates.map(async (candidate) => {
            const current = await read(candidate);
            if (!current || current.content !== candidate.content) return null;
            const { message, revision, content, threadTitle } = current;
            const { threadId, messageId } = candidate;
            const text = content.slice(0, 240);
            return {
              threadId, messageId, contentRevision: revision, candidate,
              result: {
                threadId, messageId, threadTitle, ...message.publication.attribution, timestamp: message.timestamp,
                timelineOrderAt: message.publication.timelineOrderAt, contentRevision: revision,
                snippet: { text, start: 0, end: text.length, source: 'body' as const },
                highlights: [], match: candidate.match, publiclyQuotable: true,
              },
            };
          }));
        },
        readMessageNavigationSource: navigationFor(read),
      }, embedding, decisionRoot);
      return adapter.discoverySource({ query, signal });
    },
    resolveNavigationReference(ref, binding, signal = AbortSignal.timeout(1500)) {
      return navigationFor(readFor(binding, signal))(ref);
    },
  };
}
