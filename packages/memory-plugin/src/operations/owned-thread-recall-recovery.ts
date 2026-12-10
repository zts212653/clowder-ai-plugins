import { randomUUID } from 'node:crypto';
import type { PluginThreadHost } from '@clowder-ai/plugin-sdk';
import type { openMemoryStorage } from '../open-memory-storage.js';
import { createThreadRecallIndexWriter } from './index-threads.js';

type Coordinate = { docAnchor: string; passageId: string };
type Storage = Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'runWrite'>;
const PAGE_SIZE = 32;

/** Repair private recall fences against canonical metadata before advertising the index. */
export async function reconcileOwnedThreadRecalls(
  storage: Storage,
  readHistory: NonNullable<PluginThreadHost['history']>,
  signal?: AbortSignal,
): Promise<void> {
  const { db } = storage;
  const candidates = db.prepare<{ anchor: string; passage: string; limit: number }, Coordinate>(`
    SELECT doc_anchor AS docAnchor, passage_id AS passageId FROM (
      SELECT * FROM (
        SELECT doc_anchor, passage_id FROM evidence_passages
        WHERE (doc_anchor, passage_id) > (@anchor, @passage)
          AND doc_anchor GLOB 'thread-?*' AND passage_id GLOB 'msg-?*'
        ORDER BY doc_anchor, passage_id LIMIT @limit
      )
      UNION
      SELECT * FROM (
        SELECT DISTINCT doc_anchor, passage_id FROM message_recall_index_suppressions
        WHERE (doc_anchor, passage_id) > (@anchor, @passage) AND state='prepared'
          AND doc_anchor GLOB 'thread-?*' AND passage_id GLOB 'msg-?*'
        ORDER BY doc_anchor, passage_id LIMIT @limit
      )
    ) ORDER BY doc_anchor, passage_id LIMIT @limit
  `);
  const prepared = db.prepare<[string, string], string>(
    "SELECT lease_id FROM message_recall_index_suppressions WHERE doc_anchor=? AND passage_id=? AND state='prepared'",
  ).pluck();
  let anchor = '';
  let passage = '';
  for (;;) {
    signal?.throwIfAborted();
    const page = candidates.all({ anchor, passage, limit: PAGE_SIZE });
    if (!page.length) return;
    const facts = await Promise.all(page.map(async ({ docAnchor, passageId }) => {
      signal?.throwIfAborted();
      const threadId = docAnchor.slice('thread-'.length);
      const messageId = passageId.slice('msg-'.length);
      const visibility = await readHistory(threadId, { kind: 'inspect', messageId, visibilityOnly: true });
      return {
        docAnchor, passageId, threadId, messageId,
        visibility: visibility.kind === 'inspect' ? visibility.visibility : undefined,
      };
    }));
    await storage.runWrite(() => {
      signal?.throwIfAborted();
      db.transaction(() => {
        const writer = createThreadRecallIndexWriter(db, true);
        for (const { docAnchor, passageId, threadId, messageId, visibility } of facts) {
          const leases = prepared.all(docAnchor, passageId);
          if (visibility === 'published') {
            for (const leaseId of leases) writer.apply({ kind: 'release', threadId, messageId, leaseId });
            continue;
          }
          if (leases.length && visibility !== 'recalled') continue;
          const leaseId = leases[0] ?? randomUUID();
          if (!leases.length && !writer.apply({ kind: 'prepare', threadId, messageId, leaseId })) continue;
          if (visibility === 'recalled') writer.apply({ kind: 'finalize', threadId, messageId, leaseId });
        }
        writer.refreshDerived();
      }).immediate();
    });
    const last = page.at(-1)!;
    anchor = last.docAnchor;
    passage = last.passageId;
  }
}
