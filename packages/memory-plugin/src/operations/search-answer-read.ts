import { addAbortListener } from 'node:events';
import {
  type MemorySearchAnswerReadResult,
  memorySearchAnswerCardSchema,
  memorySearchAnswerReadDispatchSchema,
} from '@clowder-ai/plugin-memory-contract/search';
import { answerDigest } from '@clowder-ai/plugin-memory-contract/search-answer';
import type { PluginMessage } from '@clowder-ai/plugin-sdk';
import type Database from 'better-sqlite3';
import type { MemoryHostPorts } from '../host-port.js';
import { savedSearchAnswerSchema } from '../message-search/answer-snapshot-schema.js';
import { type PublishedAnswerSources, projectSavedSearchAnswer } from '../message-search/answer-snapshot-source.js';

const unavailable = { status: 'unavailable' } as const;

interface PublicationRow {
  targetThreadId: string;
  boundMessageId: string;
  blockId: string;
  responseJson: string;
  responseDigest: string;
  createdAt: number;
}

export interface AnswerReadMessaging extends PublishedAnswerSources {
  get(messageId: string): Promise<PluginMessage | null>;
}

function reopenBoundSnapshot(
  row: PublicationRow | undefined,
  card: { threadId: string; responseDigest: string; forwardedFromMessageId?: string },
  input: { messageId: string; blockId: string },
) {
  if (!row || row.responseDigest !== card.responseDigest || row.responseJson.length > 24_000) return null;
  if (card.forwardedFromMessageId) {
    if (row.boundMessageId !== card.forwardedFromMessageId) return null;
  } else if (
    row.boundMessageId !== input.messageId ||
    row.targetThreadId !== card.threadId ||
    row.blockId !== input.blockId
  )
    return null;

  try {
    const saved: unknown = JSON.parse(row.responseJson);
    if (answerDigest(saved) !== row.responseDigest) return null;
    const parsed = savedSearchAnswerSchema.safeParse(saved);
    return parsed.success ? { row, answer: parsed.data } : null;
  } catch {
    return null;
  }
}

function samePublicationRow(row: PublicationRow, current: PublicationRow | undefined) {
  return (
    current?.targetThreadId === row.targetThreadId &&
    current.boundMessageId === row.boundMessageId &&
    current.blockId === row.blockId &&
    current.responseDigest === row.responseDigest &&
    current.responseJson === row.responseJson &&
    current.createdAt === row.createdAt
  );
}

export async function dispatchSearchAnswerRead(
  db: Database.Database,
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  messaging: AnswerReadMessaging,
  value: unknown,
  signal?: AbortSignal,
  decisionRepository?: string,
): Promise<MemorySearchAnswerReadResult> {
  const { input } = memorySearchAnswerReadDispatchSchema.parse(value);
  const deadlineAt = Date.now() + 15_000;
  const deadline = AbortSignal.timeout(15_000);
  const lifetime = signal ? AbortSignal.any([signal, deadline]) : deadline;
  lifetime.throwIfAborted();
  let listener: ReturnType<typeof addAbortListener> | undefined;
  const cancelled = new Promise<never>((_resolve, reject) => {
    listener = addAbortListener(lifetime, () => reject(lifetime.reason));
  });
  const read = async <T>(work: () => Promise<T>) => {
    lifetime.throwIfAborted();
    const result = await Promise.race([Promise.resolve().then(work), cancelled]);
    lifetime.throwIfAborted();
    return result;
  };

  try {
    const caller = await read(() => source.caller());
    if (caller.viewer.type !== 'user' || !caller.privateOwnerAccess) return unavailable;
    await read(() => source.assertCurrent());
    // Ordinary get supplies a coordinate only; the publication read determines body and attachment authority.
    const located = await read(() => messaging.get(input.messageId));
    if (!located || located.id !== input.messageId || located.userId !== caller.userId) return unavailable;
    const readCard = async (threadId: string, messageId: string, blockId: string) => {
      const message = await read(() => messaging.readPublished({ threadId, messageId }));
      if (message?.id !== messageId || message.threadId !== threadId || message.userId !== caller.userId) return null;
      const attachment = message.publication.richAttachments?.find(
        (block) => block.pluginId === 'official.memory' && block.blockId === blockId,
      );
      const verified = memorySearchAnswerCardSchema.safeParse({
        threadId,
        publicationRef: attachment?.reference,
        responseDigest: attachment?.referenceRevision,
        forwardedFromMessageId: attachment?.sourceMessageId,
      });
      return verified.success ? verified.data : null;
    };
    const admit = () => readCard(located.threadId, input.messageId, input.blockId);
    const card = await admit();
    if (!card) return unavailable;
    const find = db.prepare<[string, string], PublicationRow>(
      'SELECT target_thread_id AS targetThreadId, bound_message_id AS boundMessageId, block_id AS blockId, ' +
        'response_json AS responseJson, response_digest AS responseDigest, created_at AS createdAt ' +
        "FROM message_search_answer_publications WHERE publication_ref=? AND owner_user_id=? AND state='prepared' " +
        'AND bound_message_id IS NOT NULL AND block_id IS NOT NULL AND response_json IS NOT NULL',
    );
    const saved = reopenBoundSnapshot(find.get(card.publicationRef, caller.userId), card, input);
    if (!saved) return unavailable;
    const { answer, row } = saved;

    const validate = async () => {
      const current = await admit();
      if (
        current?.threadId !== card.threadId ||
        current.publicationRef !== card.publicationRef ||
        current.responseDigest !== card.responseDigest ||
        current.forwardedFromMessageId !== card.forwardedFromMessageId
      )
        return false;
      if (!card.forwardedFromMessageId) return true;
      const original = await readCard(row.targetThreadId, row.boundMessageId, row.blockId);
      return (
        original?.publicationRef === card.publicationRef &&
        original.responseDigest === card.responseDigest &&
        !original.forwardedFromMessageId
      );
    };
    const refs = [
      { threadId: card.threadId, messageId: input.messageId },
      ...(card.forwardedFromMessageId ? [{ threadId: row.targetThreadId, messageId: row.boundMessageId }] : []),
    ];
    const proof = await read(() =>
      projectSavedSearchAnswer(db, answer, input, refs, messaging, lifetime, deadlineAt, decisionRepository, validate),
    );
    if (!proof) return unavailable;
    await read(() => source.assertCurrent());
    if (!samePublicationRow(row, find.get(card.publicationRef, caller.userId))) return unavailable;
    return {
      ...proof,
      status: 'available',
      publicationRef: card.publicationRef,
      createdAt: row.createdAt,
    };
  } finally {
    listener?.[Symbol.dispose]();
  }
}
