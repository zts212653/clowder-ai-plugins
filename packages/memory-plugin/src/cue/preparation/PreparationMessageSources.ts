import type Database from 'better-sqlite3';
import {
  messageNavigationAdmissionSchema,
  type MessageNavigationAdmission,
  type MessageNavigationRead,
  type MessageSearchResult,
} from '@clowder-ai/plugin-memory-contract/search';
import type { MemoryHostPorts } from '../../host-port.js';
import type { KnowledgeDiscoverySource } from '../../knowledge-discovery.js';
import { dispatchMessageSearch } from '../../message-search/dispatch.js';
import { readMessagePassageState } from '../../message-search/message-passage-state.js';
import type { WorkPreparationRecord } from './WorkPreparationOpportunityStore.js';

type Binding = Pick<WorkPreparationRecord, 'scope' | 'sourceMessageId'>;
export interface PreparationMessageEvidence {
  discoverySource(input: { query: string; signal: AbortSignal; binding: Binding }): ReturnType<PreparationMessageSources['discoverySource']>;
  resolveNavigationReference(input: MessageNavigationRead, binding: Binding, signal?: AbortSignal): Promise<MessageNavigationAdmission | null>;
}

type SearchSource = Parameters<typeof dispatchMessageSearch>[1]
  & Required<Pick<MemoryHostPorts['memorySource'], 'readMessageNavigationSource'>>;

/** Query through the current native retrieval, and reopen a source only through canonical Host authority. */
export class PreparationMessageSources {
  constructor(
    private readonly db: Database.Database,
    private readonly source: SearchSource,
    private readonly embedding: MemoryHostPorts['memoryEmbedding'],
    private readonly decisionRoot?: string,
  ) {}

  discoverySource(input: { query: string; signal: AbortSignal }): KnowledgeDiscoverySource<
    MessageSearchResult,
    { threadId: string; messageId: string; contentRevision: string; result: MessageSearchResult }
  > {
    const project = async (result: MessageSearchResult) => {
      const { threadId, messageId, contentRevision } = result;
      const current = await this.resolveNavigationReference({ threadId, messageId, contentRevision });
      return current?.message && !current.updated ? { threadId, messageId, contentRevision, result } : null;
    };
    return {
      id: 'messages',
      read: async ({ limit, cursor, signal }) => {
        const offset = cursor ? Number(cursor) : 0;
        const end = Math.min(20, offset + limit);
        const response = await dispatchMessageSearch(this.db, this.source, this.embedding,
          { operation: 'search.messages', input: { query: input.query, mode: 'hybrid', limit: end } },
          signal ? AbortSignal.any([signal, input.signal]) : input.signal, this.decisionRoot);
        return {
          candidates: response.results.slice(offset, end),
          ...(end < 20 && response.meta.hasMore ? { nextCursor: String(end) } : {}),
        };
      },
      key: ({ threadId, messageId }) => JSON.stringify([threadId, messageId]),
      project,
      revalidate: ({ result }) => project(result),
    };
  }

  async resolveNavigationReference(input: MessageNavigationRead) {
    const docAnchor = `thread-${input.threadId}`;
    const passageId = `msg-${input.messageId}`;
    const passage = this.db.prepare<[string, string], { content: string }>(
      'SELECT content FROM evidence_passages WHERE doc_anchor=? AND passage_id=?',
    ).get(docAnchor, passageId);
    if (!passage) return null;
    const coordinate = { docAnchor, passageId, content: passage.content };
    if (!readMessagePassageState(this.db, coordinate).current) return null;
    const result = messageNavigationAdmissionSchema.nullable().parse(await this.source.readMessageNavigationSource(input));
    if (!result || result.target.threadId !== input.threadId || result.target.messageId !== input.messageId ||
      !readMessagePassageState(this.db, coordinate).current) return null;
    return result;
  }
}
