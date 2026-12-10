import { randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import type { PluginThreadHost } from '@clowder-ai/plugin-sdk';
import type Database from 'better-sqlite3';
import type { openMemoryStorage } from '../open-memory-storage.js';
import { createThreadRecallIndexWriter } from './index-threads.js';

type Coordinate = { docAnchor: string; passageId: string };
type Storage = Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'runWrite'>;
type Visibility = 'published' | 'queued' | 'recalled';
type BatchRead = (threadId: string, request: { kind: 'visibility'; messageIds: readonly string[] }) =>
  Promise<{ kind: 'visibility'; states: Readonly<Partial<Record<string, Visibility>>> }>;
const PAGE_SIZE = 128;
const FALLBACK_PAGE_SIZE = 16;
export const historyUnpublishedHold = 'memory-history-unpublished';

/** Capture the existing corpus before publishing the runtime. Live writes use canonical Host sources. */
export function initializeThreadRecallCheckpoint(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_thread_recall_scan (
      id INTEGER PRIMARY KEY CHECK(id=1),
      high_water INTEGER NOT NULL,
      checked_anchor TEXT NOT NULL DEFAULT '',
      checked_passage TEXT NOT NULL DEFAULT '',
      complete INTEGER NOT NULL DEFAULT 0
    );
    INSERT OR IGNORE INTO memory_thread_recall_scan (id, high_water)
      VALUES (1, COALESCE((SELECT MAX(id) FROM evidence_passages), 0));
  `);
}

/** Host carriers predating batch visibility keep the exact, body-free single read. */
export function threadRecallHistory(threads: PluginThreadHost | undefined) {
  if (!threads?.historyVisibility || !threads.history) return undefined;
  return {
    inspect: threads.history.bind(threads),
    batch: 'historyVisibilityBatch' in threads && threads.historyVisibilityBatch === true
      ? (threads.history.bind(threads) as unknown as BatchRead)
      : undefined,
  };
}

/** Repair the activation's historical passages and preexisting crash leases in small, durable batches. */
export async function reconcileOwnedThreadRecalls(
  storage: Storage,
  readHistory: NonNullable<PluginThreadHost['history']>,
  signal?: AbortSignal,
  readBatch?: BatchRead,
  startedAt = new Date().toISOString(),
): Promise<void> {
  const { db } = storage;
  const nextHistory = db.prepare<[number], Coordinate>(`
    SELECT p.doc_anchor AS docAnchor, p.passage_id AS passageId
    FROM memory_thread_recall_scan scan CROSS JOIN evidence_passages p
    WHERE scan.id=1 AND scan.complete=0 AND p.id<=scan.high_water
      AND (p.doc_anchor, p.passage_id) > (scan.checked_anchor, scan.checked_passage)
      AND p.doc_anchor GLOB 'thread-?*' AND p.passage_id GLOB 'msg-?*'
    ORDER BY p.doc_anchor, p.passage_id LIMIT ?
  `);
  const nextLease = db.prepare<[string, string, string, number], Coordinate>(`
    SELECT DISTINCT doc_anchor AS docAnchor, passage_id AS passageId
    FROM message_recall_index_suppressions
    WHERE (doc_anchor, passage_id) > (?, ?) AND state='prepared' AND prepared_at < ?
      AND lease_id!='${historyUnpublishedHold}'
      AND doc_anchor GLOB 'thread-?*' AND passage_id GLOB 'msg-?*'
    ORDER BY doc_anchor, passage_id LIMIT ?
  `);
  const prepared = db.prepare<[string, string, string], string>(
    `SELECT lease_id FROM message_recall_index_suppressions
      WHERE doc_anchor=? AND passage_id=? AND state='prepared' AND prepared_at < ? AND lease_id!='${historyUnpublishedHold}'`,
  ).pluck();
  const adoptHold = db.prepare(`
    UPDATE OR IGNORE message_recall_index_suppressions SET lease_id=?
    WHERE doc_anchor=? AND passage_id=? AND lease_id=? AND state='prepared'
  `);
  const advance = db.prepare('UPDATE memory_thread_recall_scan SET checked_anchor=?, checked_passage=? WHERE id=1');
  const complete = db.prepare('UPDATE memory_thread_recall_scan SET complete=1 WHERE id=1 AND complete=0');
  const limit = readBatch ? PAGE_SIZE : FALLBACK_PAGE_SIZE;
  let leaseAnchor = '';
  let leasePassage = '';

  for (const recoverLeases of [true, false]) {
    for (;;) {
      await setImmediate(undefined, { signal });
      const page = recoverLeases
        ? nextLease.all(leaseAnchor, leasePassage, startedAt, limit)
        : nextHistory.all(limit);
      const last = page.at(-1);
      if (!last) {
        if (!recoverLeases) await storage.runWrite(() => {
          signal?.throwIfAborted();
          complete.run();
        });
        break;
      }
      const threads = new Map<string, Coordinate[]>();
      for (const item of page) {
        const batch = threads.get(item.docAnchor);
        if (batch) batch.push(item);
        else threads.set(item.docAnchor, [item]);
      }
      const reads = Promise.allSettled([...threads].map(async ([docAnchor, items]) => {
        const threadId = docAnchor.slice('thread-'.length);
        const coordinates = items.map(({ passageId }) => ({
          messageId: passageId.slice('msg-'.length),
          leases: prepared.all(docAnchor, passageId, startedAt),
        }));
        if (readBatch) {
          const response = await readBatch(threadId, {
            kind: 'visibility',
            messageIds: coordinates.map(({ messageId }) => messageId),
          });
          return coordinates.map(({ messageId, leases }) => ({
            threadId, messageId, leases, visibility: response.states[messageId],
          }));
        }
        const inspected = await Promise.allSettled(coordinates.map(async ({ messageId, leases }) => {
          const response = await readHistory(threadId, { kind: 'inspect', messageId, visibilityOnly: true });
          return {
            threadId, messageId, leases,
            visibility: response.kind === 'inspect' ? response.visibility : undefined,
          };
        }));
        return inspected.map((row) => {
          if (row.status === 'rejected') throw row.reason;
          return row.value;
        });
      }));
      const results = signal
        ? await new Promise<Awaited<typeof reads>>((resolve, reject) => {
            const listener = addAbortListener(signal, () => reject(signal.reason));
            void reads.then(resolve, reject).finally(() => listener[Symbol.dispose]());
          })
        : await reads;
      signal?.throwIfAborted();
      const facts = results.flatMap((row) => {
        if (row.status === 'rejected') throw row.reason;
        return row.value;
      });
      await storage.runWrite(() => {
        signal?.throwIfAborted();
        db.transaction(() => {
          const writer = createThreadRecallIndexWriter(db, true);
          let dirty = false;
          for (const { threadId, messageId, leases, visibility } of facts) {
            if (visibility === 'published') {
              for (const leaseId of leases) {
                if (writer.apply({ kind: 'release', threadId, messageId, leaseId })) dirty = true;
              }
              continue;
            }
            if (recoverLeases && !leases.length) continue;
            if (visibility === 'recalled') {
              const leaseId = leases[0] ?? randomUUID();
              if (!leases.length && writer.apply({ kind: 'prepare', threadId, messageId, leaseId })) dirty = true;
              if (writer.apply({ kind: 'finalize', threadId, messageId, leaseId })) dirty = true;
            } else {
              // Keep a reversible hold on unseen sources without repeatedly treating it as a crashed recall.
              const adopted = leases[0] && adoptHold.run(
                historyUnpublishedHold, 'thread-' + threadId, 'msg-' + messageId, leases[0],
              ).changes;
              if (!adopted && writer.apply({ kind: 'prepare', threadId, messageId, leaseId: historyUnpublishedHold })) {
                dirty = true;
              }
              for (const leaseId of leases) {
                if (writer.apply({ kind: 'release', threadId, messageId, leaseId })) dirty = true;
              }
            }
          }
          if (dirty) writer.refreshDerived();
          if (!recoverLeases) advance.run(last.docAnchor, last.passageId);
        }).immediate();
      });
      if (recoverLeases) {
        leaseAnchor = last.docAnchor;
        leasePassage = last.passageId;
      }
    }
  }
}
