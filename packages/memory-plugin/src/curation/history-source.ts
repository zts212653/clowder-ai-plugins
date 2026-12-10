import type {
  CurationReadBatch,
  CurationNativeUsage,
  CurationThread,
} from '@clowder-ai/plugin-memory-contract/curation';
import type { DocumentEncoding, PluginThreadHost, PluginThreadSummary } from '@clowder-ai/plugin-sdk';
import { projectCurationMessage } from './history-message.js';
import type { CurationMemberRuns } from './member-runs.js';

type Coordinate = { threadId: string; messageId: string };
type Audience = 'status' | 'ordinary';
type CurationReadInput = {
  threadId: string;
  after: string | null;
  limit: number;
  startedAt?: number;
  until?: string | null;
};

export interface CurationHistory {
  listThreads(audience?: Audience, signal?: AbortSignal): Promise<readonly CurationThread[]>;
  readThread(input: { threadId: string }): Promise<CurationThread | null>;
  hasStatusSource(input: Coordinate): Promise<boolean>;
  hasReadableSource(input: Coordinate): Promise<boolean>;
  lastActivity(input: { threadId: string }): Promise<number | null>;
  latestCursor(input: { threadId: string }): Promise<string | null>;
  canonicalizeCursor(input: { threadId: string; cursor: string }): Promise<string | null>;
  readBatch(input: CurationReadInput, signal?: AbortSignal): Promise<CurationReadBatch>;
}
export interface CurationEffects {
  operationsThread(input: { ensure: boolean }): Promise<string>;
  publishAttempt(input: {
    attemptId: string;
    content: string;
    usage: CurationNativeUsage;
    messageCount: number;
    elapsedMs: number;
    success: boolean;
  }): Promise<void>;
  encodeCurationDocument(input: { anchor: string; text: string }): Promise<DocumentEncoding | null>;
  isCurationEmbeddingCurrent(input: { anchor: string; bindingId: string }): Promise<boolean>;
}

export type CurationRuntimeSource = CurationEffects & CurationHistory & CurationMemberRuns;

const LIST_LIMIT = 50;

export function createCurationHistory(threads: Pick<PluginThreadHost, 'get' | 'list' | 'history'> | undefined, ownerUserId: string): CurationHistory {
  const history = threads?.history?.bind(threads);
  if (!threads || !history) throw new Error('Curation requires the neutral thread history capability');

  const canRead = (thread: PluginThreadSummary) =>
    thread.createdBy === ownerUserId || (thread.id === 'default' && thread.createdBy === 'system');
  const project = (thread: PluginThreadSummary, audience: Audience): CurationThread => ({
    id: thread.id,
    title: audience === 'status' ? thread.title?.trim() || '未命名对话' : thread.title || thread.id,
    createdAt: thread.createdAt,
    ...(thread.systemManaged && { systemKind: 'system' }),
  });
  const inspect = async ({ threadId, messageId }: Coordinate) => {
    const result = await history(threadId, { kind: 'inspect', messageId });
    if (result.kind !== 'inspect') throw new Error('Unexpected thread history response');
    return result;
  };
  const head = async (threadId: string) => {
    const result = await history(threadId, { kind: 'head' });
    if (result.kind !== 'head') throw new Error('Unexpected thread history response');
    return result;
  };

  return {
    async listThreads(audience = 'ordinary', signal) {
      const found = new Map<string, CurationThread>();
      let before: { id: string; lastActiveAt: number } | undefined;
      for (;;) {
        signal?.throwIfAborted();
        const page = await threads.list({ limit: LIST_LIMIT, ...(before && { before }) });
        signal?.throwIfAborted();
        const visible = page.filter(
          (thread) => canRead(thread) || (audience === 'status' && thread.createdBy === 'system'),
        );
        for (const thread of visible) found.set(thread.id, project(thread, audience));
        const last = page.at(-1);
        if (!last || page.length < LIST_LIMIT) return [...found.values()];
        before = { id: last.id, lastActiveAt: last.lastActiveAt };
      }
    },
    async readThread({ threadId }) {
      const thread = await threads.get(threadId);
      return thread && canRead(thread) ? project(thread, 'ordinary') : null;
    },
    async hasStatusSource(input) {
      return (await inspect(input)).published;
    },
    async hasReadableSource(input) {
      return (await inspect(input)).message !== null;
    },
    async lastActivity({ threadId }) {
      return (await head(threadId)).lastActivityAt;
    },
    async latestCursor({ threadId }) {
      return (await head(threadId)).cursor;
    },
    async canonicalizeCursor({ threadId, cursor }) {
      const result = await history(threadId, { kind: 'resolve', cursor });
      if (result.kind !== 'resolve') throw new Error('Unexpected thread history response');
      return result.cursor;
    },
    async readBatch({ threadId, ...request }, signal) {
      signal?.throwIfAborted();
      const result = await history(threadId, { kind: 'forward', ...request });
      signal?.throwIfAborted();
      if (result.kind !== 'forward') throw new Error('Unexpected thread history response');
      const messages = await Promise.all(
        result.scanned.flatMap(({ message }) =>
          message
            ? [
                projectCurationMessage(message, async (quoteThreadId, messageId) => {
                  const match = await threads.get(quoteThreadId);
                  if (!match || !canRead(match)) return undefined;
                  return (await inspect({ threadId: quoteThreadId, messageId })).authorCatId;
                }),
              ]
            : [],
        ),
      );
      return {
        messages,
        scannedMessages: result.scanned.map(({ id, cursor, textLength }) => ({
          id,
          cursor,
          tokenCount: Math.ceil(textLength / 4),
        })),
        scanIncomplete: result.scanIncomplete,
      };
    },
  };
}
