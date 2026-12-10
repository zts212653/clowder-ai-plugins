import type { PluginPublishedMessage, PluginPublishedMessageRef } from '@clowder-ai/plugin-sdk';
import type Database from 'better-sqlite3';
import type { SavedSearchAnswer } from './answer-snapshot-schema.js';
import { readMessagePassageState } from './message-passage-state.js';
import { projectPublishedContent } from './published-content-revision.js';

export type AnswerCoordinate = { readonly threadId: string; readonly messageId: string };
export type AnswerRow = SavedSearchAnswer['results'][number];

export interface PublishedAnswerSources {
  readPublished(reference: PluginPublishedMessageRef): Promise<PluginPublishedMessage | null>;
  beginPublishedSnapshot?(references: readonly AnswerCoordinate[]): Promise<{ snapshotId: string } | null>;
  finishPublishedSnapshot?(snapshotId: string): Promise<boolean>;
}

export function canonicalAnswerSourceReader(
  db: Database.Database,
  readPublished: PublishedAnswerSources['readPublished'],
  signal: AbortSignal,
) {
  return async (reference: AnswerCoordinate) => {
    signal.throwIfAborted();
    const message = await readPublished({ threadId: reference.threadId, messageId: reference.messageId });
    signal.throwIfAborted();
    if (
      !message ||
      message.threadId !== reference.threadId ||
      message.id !== reference.messageId ||
      !Number.isFinite(message.timestamp)
    )
      return null;
    const { content, revision } = projectPublishedContent({
      content: message.content,
      contentBlocks: message.contentBlocks,
      richBlocks: message.extra?.rich?.blocks,
    });
    const { current, suppressThreadTitle } = readMessagePassageState(db, {
      docAnchor: 'thread-' + reference.threadId,
      passageId: 'msg-' + reference.messageId,
      content,
    });
    if (!current) return null;
    return {
      message,
      revision,
      content,
      threadTitle: suppressThreadTitle
        ? '原对话 (' + reference.threadId + ')'
        : (message.publication.threadTitle ?? reference.threadId),
    };
  };
}

export type AnswerSourceReader = ReturnType<typeof canonicalAnswerSourceReader>;

export async function revalidateAnswerRow(row: AnswerRow, read: AnswerSourceReader): Promise<AnswerRow | null> {
  const current = await read(row);
  if (!current || current.revision !== row.contentRevision) return null;
  if (!row.selection) return { ...row };
  const { message, threadTitle } = current;
  const { attribution, sourceDigest, timelineOrderAt } = message.publication;
  if (sourceDigest !== row.selection.sourceDigest) return null;
  const quoteOrigin = row.selection.quotation?.origin;
  if (quoteOrigin) {
    const original = await read(quoteOrigin);
    if (
      !original ||
      original.revision !== quoteOrigin.contentRevision ||
      original.message.publication.sourceDigest !== quoteOrigin.sourceDigest
    )
      return null;
  }
  return {
    ...row,
    threadTitle,
    speaker: attribution.speaker,
    speakerLabel: attribution.speakerLabel,
    timestamp: message.timestamp,
    timelineOrderAt,
    publiclyQuotable: true,
  };
}

export async function withPublishedAnswerSnapshot<T>(
  sources: PublishedAnswerSources,
  references: readonly AnswerCoordinate[],
  signal: AbortSignal,
  read: () => Promise<T>,
): Promise<T | null> {
  const { beginPublishedSnapshot, finishPublishedSnapshot } = sources;
  if (!beginPublishedSnapshot || !finishPublishedSnapshot) return null;
  const exact = [
    ...new Map(
      references.map(({ threadId, messageId }) => [JSON.stringify([threadId, messageId]), { threadId, messageId }]),
    ).values(),
  ];
  const snapshot = await beginPublishedSnapshot(exact);
  if (!snapshot) return null;
  let intact = false;
  let result: T;
  try {
    result = await read();
  } finally {
    intact = await finishPublishedSnapshot(snapshot.snapshotId);
  }
  signal.throwIfAborted();
  return intact ? result : null;
}
