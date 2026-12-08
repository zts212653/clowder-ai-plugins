import { addAbortListener } from 'node:events';
import {
  type MemorySearchAnswerReadPort,
  type MemorySearchAnswerReadResult,
  memorySearchAnswerCardSchema,
  memorySearchAnswerProofResultSchema,
  memorySearchAnswerReadDispatchSchema,
} from '@clowder-ai/plugin-memory-contract/search';
import { answerDigest } from '@clowder-ai/plugin-memory-contract/search-answer';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import type { MemoryHostPorts } from '../host-port.js';

const unavailable = { status: 'unavailable' } as const;
const snapshotShape = z.object({ results: z.record(z.unknown()).array().max(20) });
function readSnapshot(json: string) {
  if (json.length > 24_000) return null;
  try {
    const value: unknown = JSON.parse(json);
    const parsed = snapshotShape.safeParse(value);
    return parsed.success ? { value, count: parsed.data.results.length } : null;
  } catch {
    return null;
  }
}

interface PublicationRow {
  targetThreadId: string;
  boundMessageId: string;
  blockId: string;
  responseJson: string;
  responseDigest: string;
  createdAt: number;
}

export async function dispatchSearchAnswerRead(
  db: Database.Database,
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  host: MemorySearchAnswerReadPort,
  value: unknown,
  signal?: AbortSignal,
): Promise<MemorySearchAnswerReadResult> {
  const { input } = memorySearchAnswerReadDispatchSchema.parse(value);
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
    const admit = () =>
      read(async () => memorySearchAnswerCardSchema.nullable().parse(await host.admitAnswerCard(input)));
    const card = await admit();
    if (!card) return unavailable;
    const find = db.prepare<[string, string], PublicationRow>(
      `SELECT target_thread_id AS targetThreadId, bound_message_id AS boundMessageId, block_id AS blockId,
        response_json AS responseJson, response_digest AS responseDigest, created_at AS createdAt
        FROM message_search_answer_publications
        WHERE publication_ref=? AND owner_user_id=? AND state='prepared'
          AND bound_message_id IS NOT NULL AND block_id IS NOT NULL AND response_json IS NOT NULL`,
    );
    const row = find.get(card.publicationRef, caller.userId);
    if (!row || row.responseDigest !== card.responseDigest) return unavailable;
    if (card.forwardedFromMessageId) {
      if (row.boundMessageId !== card.forwardedFromMessageId) return unavailable;
    } else if (
      row.boundMessageId !== input.messageId ||
      row.targetThreadId !== card.threadId ||
      row.blockId !== input.blockId
    )
      return unavailable;
    const saved = readSnapshot(row.responseJson);
    if (!saved || answerDigest(saved.value) !== row.responseDigest) return unavailable;
    const proof = memorySearchAnswerProofResultSchema.parse(
      await read(() =>
        host.proveAnswerSnapshot({
          ...input,
          publicationRef: card.publicationRef,
          responseDigest: row.responseDigest,
          targetThreadId: row.targetThreadId,
          boundMessageId: row.boundMessageId,
          boundBlockId: row.blockId,
          responseJson: row.responseJson,
        }),
      ),
    );
    if (proof.status !== 'verified') return unavailable;
    const verified = readSnapshot(proof.responseJson);
    if (!verified || (saved.count > 0 && verified.count === 0)) return unavailable;
    const currentCard = await admit();
    await read(() => source.assertCurrent());
    const currentRow = find.get(card.publicationRef, caller.userId);
    if (
      !currentRow ||
      !currentCard ||
      currentCard.threadId !== card.threadId ||
      currentCard.publicationRef !== card.publicationRef ||
      currentCard.responseDigest !== card.responseDigest ||
      currentCard.forwardedFromMessageId !== card.forwardedFromMessageId ||
      currentRow.targetThreadId !== row.targetThreadId ||
      currentRow.boundMessageId !== row.boundMessageId ||
      currentRow.blockId !== row.blockId ||
      currentRow.responseDigest !== row.responseDigest ||
      currentRow.responseJson !== row.responseJson ||
      currentRow.createdAt !== row.createdAt
    )
      return unavailable;
    return {
      status: 'available',
      publicationRef: card.publicationRef,
      createdAt: row.createdAt,
      responseJson: proof.responseJson,
      changedSources: proof.changedSources,
      decisionUpdated: proof.decisionUpdated,
      ...(proof.readRefs ? { readRefs: proof.readRefs } : {}),
    };
  } finally {
    listener?.[Symbol.dispose]();
  }
}
