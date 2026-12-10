import { createHash } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import type { MemoryThreadIndexWrite } from '@clowder-ai/plugin-memory-contract/maintenance';
import type { PluginThreadMessage } from '@clowder-ai/plugin-sdk';
import type Database from 'better-sqlite3';
import { projectPublishedContent } from '../message-search/published-content-revision.js';
import { applyThreadIndexWrite, retireThreadIndexPassages } from './index-threads.js';
import { historyUnpublishedHold } from './owned-thread-recall-recovery.js';

export type ThreadIndexHead = {
  id: string;
  title: string | null;
  participants: readonly string[];
  backlogItemId?: string;
  storedSummary?: string;
  metadataOnly?: boolean;
  publicFeatureRefs?: readonly string[];
  lastActiveAt: number;
};

export type OwnerThreadIndexMessage = NonNullable<PluginThreadMessage['storedContent']> & {
  id: string;
  content: string;
};

type OwnerThreadSource = {
  list(threadId?: string): Promise<readonly ThreadIndexHead[]>;
  has(id: string): Promise<boolean>;
  messages(id: string, limit: number): Promise<readonly OwnerThreadIndexMessage[]>;
};

const sharedMetadataSource = 'shared_thread_directory';

type RefreshScope = {
  threadId?: string;
  force?: boolean;
  onArchiveScan?: () => Promise<void>;
  signal?: AbortSignal;
  assertCurrent: () => Promise<void>;
};

const projectMessage = (message: OwnerThreadIndexMessage) =>
  projectPublishedContent({
    content: message.content,
    contentBlocks: message.contentBlocks,
    richBlocks: message.richBlocks,
  }).content;

function threadSummary(messages: readonly OwnerThreadIndexMessage[], suppressed: ReadonlySet<string>) {
  let summary = '';
  for (const message of messages) {
    if (suppressed.has(message.id) || message.origin === 'briefing') continue;
    const body = projectMessage(message);
    if (!body) continue;
    summary += (summary ? '\n' : '') + '[' + (message.catId ?? 'user') + '] ' + body;
    if (summary.length > 3000) {
      const preceding = summary.charCodeAt(2996);
      const following = summary.charCodeAt(2997);
      const cutsPair = preceding >= 0xd800 && preceding <= 0xdbff && following >= 0xdc00 && following <= 0xdfff;
      return summary.slice(0, cutsPair ? 2996 : 2997) + '...';
    }
  }
  return summary;
}

export function createOwnedThreadIndexRefresh(
  storage: { db: Database.Database; runWrite<T>(work: () => T | Promise<T>): Promise<T> },
  source: OwnerThreadSource,
  backfillArchive?: (threadId: string, assertCurrent: () => Promise<void>) => Promise<void>,
) {
  const { db } = storage;
  const readHash = db.prepare<[string], { sourceHash: string | null; provenanceSource: string | null }>(
    "SELECT source_hash AS sourceHash,provenance_source AS provenanceSource FROM evidence_docs WHERE kind='thread' AND anchor=?",
  );
  const readSuppressions = db
    .prepare<[string], string>(
      'SELECT DISTINCT passage_id FROM message_recall_index_suppressions WHERE doc_anchor=? ORDER BY passage_id',
    )
    .pluck();
  const pendingMentions = db.prepare('SELECT 1 FROM entity_mention_pending_docs WHERE doc_anchor=?');
  const releaseHistory = db.prepare(`
    DELETE FROM message_recall_index_suppressions AS historical
    WHERE doc_anchor=? AND passage_id=? AND lease_id=? AND state='prepared' AND NOT EXISTS (
      SELECT 1 FROM message_recall_index_suppressions live
      WHERE live.doc_anchor=historical.doc_anchor AND live.passage_id=historical.passage_id
        AND live.lease_id!=historical.lease_id
    )
  `);
  const discardHistorySnapshot = db.prepare(`
    DELETE FROM message_recall_index_snapshots WHERE doc_anchor=? AND passage_id=?
  `);
  const previous = db.prepare<[], { anchor: string; sourceHash: string | null }>(
    "SELECT anchor, source_hash AS sourceHash FROM evidence_docs WHERE kind='thread' AND anchor LIKE 'thread-%'",
  );

  return async ({ threadId: target, force, signal, assertCurrent, onArchiveScan }: RefreshScope) => {
    const startedAt = Date.now();
    const current = async () => {
      signal?.throwIfAborted();
      await assertCurrent();
      signal?.throwIfAborted();
    };
    const write = <T>(work: () => T) =>
      storage.runWrite(async () => {
        await current();
        return db.transaction(work).immediate();
      });
    const apply = (input: MemoryThreadIndexWrite['input']) => applyThreadIndexWrite(db, input);
    const targetAnchor = target ? 'thread-' + target : undefined;
    const targetHead = targetAnchor ? readHash.get(targetAnchor) : undefined;
    const candidates = target
      ? targetAnchor && targetHead ? [{ anchor: targetAnchor, sourceHash: targetHead.sourceHash }] : []
      : previous.all();
    await current();
    const threads = await source.list(target);
    const live = new Set(threads.map(({ id }) => id));
    let docsIndexed = 0;
    let docsSkipped = 0;
    for (const thread of threads) {
      await setImmediate(undefined, { signal });
      const threadId = thread.id;
      const anchor = 'thread-' + threadId;
      const prior = readHash.get(anchor);
      const expectedSourceHash = prior?.sourceHash ?? null;
      const suppressedIds = readSuppressions
        .all(anchor)
        .map((id) => id.slice('msg-'.length))
        .sort();
      const suppressed = new Set(suppressedIds);
      const title = suppressed.size
        ? 'Thread ' + threadId.slice(0, 12)
        : (thread.title ?? 'Thread ' + threadId.slice(0, 12));
      const keywords = [
        ...thread.participants,
        ...(thread.backlogItemId ? [thread.backlogItemId] : (thread.publicFeatureRefs ?? [])),
      ];
      const read = (limit: number) =>
        source.messages(threadId, limit).catch(async () => {
          await current();
          return [];
        });
      const summary = thread.metadataOnly
        ? undefined
        : threadSummary(await read(100), suppressed) || (!suppressed.size && thread.storedSummary) || title;
      const sourceHash = createHash('sha256')
        .update(JSON.stringify({ title, summary, keywords }))
        .digest('hex')
        .slice(0, 16);
      const shouldWrite =
        force ||
        sourceHash !== expectedSourceHash ||
        (thread.metadataOnly && prior?.provenanceSource !== sharedMetadataSource);
      if (shouldWrite) {
        const published = await write(() => {
          const applied = apply({
            kind: 'document',
            threadId,
            item: {
              anchor,
              kind: 'thread',
              status: 'active',
              title,
              ...(summary !== undefined ? { summary } : {}),
              ...(thread.metadataOnly ? { provenance: { tier: 'derived', source: sharedMetadataSource } } : {}),
              ...(keywords.length ? { keywords } : {}),
              sourcePath: 'threads/' + threadId,
              sourceHash,
              updatedAt: new Date(thread.lastActiveAt).toISOString(),
              authority: 'observed',
            },
            expectedSourceHash,
            suppressed: suppressedIds,
          });
          if (!applied || !thread.metadataOnly) return applied;
          // Shared threads have no owner-specific saved rollup. Keep old imported bodies out of this projection.
          db.prepare('UPDATE evidence_docs SET summary=NULL,source_hash=? WHERE anchor=?').run(sourceHash, anchor);
          if (prior?.provenanceSource !== sharedMetadataSource) {
            retireThreadIndexPassages(db, anchor);
            const prefix = threadId + '/';
            db.prepare('DELETE FROM transcript_backfill_files WHERE substr(file_path,1,length(?))=?').run(
              prefix,
              prefix,
            );
          }
          if (pendingMentions.get(anchor)) apply({ kind: 'mentions', threadId });
          return applied;
        });
        docsIndexed += published;
        docsSkipped += 1 - published;
      } else {
        docsSkipped++;
      }

      if (thread.metadataOnly) continue;
      const passages = (await read(2000))
        .filter(({ origin }) => origin !== 'briefing')
        .flatMap((message, position) => {
          const content = projectMessage(message);
          return content
            ? [
                {
                  id: 'msg-' + message.id,
                  speaker: message.catId ?? 'user',
                  position,
                  content,
                  createdAt: new Date(message.timestamp).toISOString(),
                },
              ]
            : [];
        });
      for (let offset = 0; offset < passages.length; offset += 16) {
        await write(() => {
          const batch = passages.slice(offset, offset + 16);
          for (const { id } of batch) {
            // The owner-scoped live source proves publication. Use the current body and keep any live recall lease.
            if (releaseHistory.run(anchor, id, historyUnpublishedHold).changes) discardHistorySnapshot.run(anchor, id);
          }
          return apply({ kind: 'messages', threadId, passages: batch });
        });
      }
      if (pendingMentions.get(anchor)) await write(() => apply({ kind: 'mentions', threadId }));
    }
    if (backfillArchive) {
      await onArchiveScan?.();
      for (const thread of threads) {
        await setImmediate(undefined, { signal });
        await backfillArchive(thread.id, current);
      }
    }
    let removed = 0;
    for (const { anchor, sourceHash } of candidates) {
      const threadId = anchor.slice('thread-'.length);
      if (live.has(threadId) || (await source.has(threadId))) continue;
      removed += await write(() =>
        readHash.get(anchor)?.sourceHash === sourceHash ? apply({ kind: 'remove', threadId }) : 0,
      );
    }
    if (docsIndexed || removed) await write(() => apply({ kind: 'aliases' }));
    return {
      docsIndexed,
      docsSkipped,
      durationMs: Date.now() - startedAt,
      metadataOnly: threads.filter((thread) => thread.metadataOnly).map(({ id }) => id),
    };
  };
}
