import { createHash } from 'node:crypto';
import {
  type MemoryIndexSummaryCommit,
  memoryIndexSummaryCommit,
  memoryIndexSummaryMaintain,
} from '@clowder-ai/plugin-memory-contract/maintenance';
import type { MemoryHostPorts } from '../host-port.js';
import type { openMemoryStorage } from '../open-memory-storage.js';

const overviewRevision = (summary: string | null): string =>
  createHash('sha256').update(summary ?? '').digest('hex');

interface FenceRow {
  readonly leaseId: string;
  readonly state: 'prepared' | 'committed';
  readonly committedAt: string | null;
}

type SummaryDatabase = Awaited<ReturnType<typeof openMemoryStorage>>['db'];
type SummaryInput = MemoryIndexSummaryCommit['input'];
type SummaryState = {
  last_summarized_message_id: string | null;
  pending_message_count: number;
  pending_token_count: number;
  pending_signal_flags: number;
};

function fenceIsCurrent(db: SummaryDatabase, threadId: string, fence: SummaryInput['fence']) {
  const rows = db.prepare<[string], FenceRow>(
    `SELECT lease_id AS leaseId, state, committed_at AS committedAt
     FROM message_recall_index_suppressions WHERE doc_anchor=? ORDER BY passage_id, lease_id`,
  ).all(`thread-${threadId}`);
  return !rows.some((row) => row.state === 'prepared') &&
    rows.map((row) => `${row.leaseId}:${row.committedAt ?? ''}`).join('|') === fence.committedEpoch;
}

function readState(db: SummaryDatabase, threadId: string) {
  return db.prepare<[string], SummaryState>(
    `SELECT last_summarized_message_id,pending_message_count,pending_token_count,pending_signal_flags
     FROM summary_state WHERE thread_id=?`,
  ).get(threadId);
}

function retainCounts(current: SummaryState | undefined, processed: SummaryInput['processed'], pending: SummaryInput['pending']) {
  const count = Math.max(pending.count, (current?.pending_message_count ?? 0) - processed.count);
  return [
    count,
    count ? Math.max(pending.tokens, (current?.pending_token_count ?? 0) - processed.tokens) : 0,
    count ? (current?.pending_signal_flags ?? 0) : 0,
    Number(count > 0),
  ] as const;
}

function advanceBackfill(db: SummaryDatabase, owner: string, threadId: string, task: NonNullable<SummaryInput['backfill']>) {
  return db.prepare(
    `UPDATE thread_curation_state SET backfill_cursor=?,backfill_complete=?
     WHERE owner_user_id=? AND thread_id=? AND backfill_cursor IS ? AND backfill_complete=0`,
  ).run(task.cursor, Number(task.complete), owner, threadId, task.expectedCursor).changes > 0;
}

/**
 * One generated summary projection is committed by the single writer.
 *
 * The caller supplies the body (merged summary + segments), the cursor
 * (watermark) and the fence it observed before generation. Every CAS below is
 * re-checked inside this transaction so a concurrent recall or append cannot be
 * overwritten by a stale projection.
 */
export async function dispatchSummaryCommit(
  storage: Awaited<ReturnType<typeof openMemoryStorage>>,
  source: MemoryHostPorts['memorySource'],
  owner: string,
  value: unknown,
): Promise<{ committed: boolean }> {
  const { input } = memoryIndexSummaryCommit.parse(value);
  const { userId, viewer } = await source.caller();
  if (viewer.type !== 'user' || userId !== owner || (input.curationState && input.curationState.ownerUserId !== owner)) {
    throw new Error('summary_commit_owner_required');
  }
  const { db } = storage;
  return storage.runWrite(async () => {
    await source.assertCurrent();
    return db.transaction(() => {
      const anchor = `thread-${input.threadId}`;
      const live = db.prepare<[string], { summary: string | null }>('SELECT summary FROM evidence_docs WHERE anchor=?').get(anchor);
      if (overviewRevision(live?.summary ?? null) !== overviewRevision(input.expectedSummary)) return { committed: false };

      if (!fenceIsCurrent(db, input.threadId, input.fence)) return { committed: false };

      const pending = readState(db, input.threadId);
      if (!live || (!pending && !input.backfill) || (pending?.last_summarized_message_id ?? null) !== input.expectedWatermark) {
        return { committed: false };
      }
      if (input.backfill) {
        if (!advanceBackfill(db, owner, input.threadId, input.backfill)) return { committed: false };
        db.prepare('INSERT OR IGNORE INTO summary_state(thread_id) VALUES (?)').run(input.threadId);
      }

      const insertSegment = db.prepare(
        `INSERT INTO summary_segments
         (id, thread_id, level, from_message_id, to_message_id, message_count,
          summary, topic_key, topic_label, boundary_reason, boundary_confidence,
          related_segment_ids, model_id, prompt_version, generated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const segment of input.segments) {
        insertSegment.run(
          `seg-${input.threadId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          input.threadId,
          1,
          segment.fromMessageId,
          segment.toMessageId,
          segment.messageCount,
          segment.summary,
          segment.topicKey,
          segment.topicLabel,
          segment.boundaryReason,
          segment.boundaryConfidence,
          segment.relatedSegmentIds ? JSON.stringify(segment.relatedSegmentIds) : null,
          input.modelId,
          input.promptVersion,
          input.now,
        );
      }
      db.prepare('UPDATE evidence_docs SET summary = ?, source_hash = ?, updated_at = ? WHERE anchor = ?').run(
        input.mergedSummary,
        input.curationState?.summaryRevision ?? `abstractive-${Date.now()}`,
        input.now,
        anchor,
      );
      db.prepare(
        `UPDATE summary_state SET
          pending_input_revision = pending_input_revision + 1,
          last_summarized_message_id = ?, pending_message_count = ?,
          pending_token_count = ?, pending_signal_flags = ?, carry_over = ?,
          summary_type = 'abstractive', last_abstractive_at = ?, abstractive_token_count = ?
         WHERE thread_id = ?`,
      ).run(
        input.cursor,
        ...retainCounts(pending, input.processed, input.pending),
        input.now,
        Math.round(input.totalTokens),
        input.threadId,
      );
      if (input.curationState) {
        db.prepare(
          `INSERT INTO thread_curation_state
            (owner_user_id,thread_id,session_id,provider_identity,summary_revision,directory_line)
            VALUES (?,?,?,?,?,?) ON CONFLICT(owner_user_id,thread_id) DO UPDATE SET
            session_id=excluded.session_id,provider_identity=excluded.provider_identity,
            summary_revision=excluded.summary_revision,directory_line=excluded.directory_line`,
        ).run(
          input.curationState.ownerUserId,
          input.threadId,
          input.curationState.sessionId,
          input.curationState.providerIdentity,
          input.curationState.summaryRevision,
          input.curationState.directoryLine,
        );
      }
      return { committed: true };
    }).immediate();
  });
}

export async function dispatchSummaryMaintenance(
  storage: Awaited<ReturnType<typeof openMemoryStorage>>,
  source: MemoryHostPorts['memorySource'],
  owner: string,
  value: unknown,
) {
  const { input } = memoryIndexSummaryMaintain.parse(value);
  const { userId, viewer } = await source.caller();
  if (viewer.type !== 'user' || userId !== owner) throw new Error('summary_maintenance_owner_required');
  const { db } = storage;
  return storage.runWrite(async () => {
    await source.assertCurrent();
    return db.transaction(() => {
      switch (input.kind) {
        case 'reset':
          db.prepare(`UPDATE summary_state SET last_summarized_message_id=NULL, pending_message_count=0, pending_token_count=0,
            pending_signal_flags=0, carry_over=0, pending_input_revision=pending_input_revision+1`).run();
          return true;
        case 'mark-dirty':
          db.prepare(`UPDATE summary_state SET pending_message_count=MAX(pending_message_count,1),
            pending_input_revision=pending_input_revision+1`).run();
          return true;
        case 'take-session': {
          const prior = db.prepare(`SELECT session_id AS sessionId, provider_identity AS providerIdentity,
            summary_revision AS summaryRevision FROM thread_curation_state WHERE owner_user_id=? AND thread_id=?`).get(owner, input.threadId);
          db.prepare('UPDATE thread_curation_state SET session_id=NULL WHERE owner_user_id=? AND thread_id=?').run(owner, input.threadId);
          return prior ?? null;
        }
        case 'backfill-init': {
          const row = db.prepare<[string], { summary: string | null }>('SELECT summary FROM evidence_docs WHERE anchor=?')
            .get(`thread-${input.threadId}`);
          db.prepare(`INSERT OR IGNORE INTO thread_curation_state
            (owner_user_id,thread_id,session_id,provider_identity,summary_revision,directory_line,backfill_target,backfill_complete)
            VALUES (?,?,NULL,'initializing',?,'',?,?)`).run(
            owner, input.threadId, overviewRevision(row?.summary ?? null), input.target, Number(input.complete),
          );
          return true;
        }
        case 'backfill-attempt':
          return db.prepare(`UPDATE thread_curation_state SET backfill_attempt_order=
            (SELECT COALESCE(MAX(backfill_attempt_order),0)+1 FROM thread_curation_state WHERE owner_user_id=?)
            WHERE owner_user_id=? AND thread_id=? AND backfill_complete=0 AND backfill_cursor IS ?`)
            .run(owner, owner, input.threadId, input.cursor).changes > 0;
        case 'ensure-document':
          db.prepare(`INSERT OR IGNORE INTO evidence_docs(anchor,kind,status,title,summary,updated_at)
            VALUES (?,'thread','active',?,NULL,?)`).run(`thread-${input.threadId}`, input.title, input.now);
          return true;
        case 'reconcile':
          if (!fenceIsCurrent(db, input.threadId, input.fence)) return false;
          return db.prepare(`UPDATE summary_state SET pending_message_count=?,pending_token_count=?,
            pending_signal_flags=CASE WHEN ?=0 THEN 0 ELSE pending_signal_flags END,
            carry_over=CASE WHEN ?=0 THEN 0 ELSE carry_over END,pending_input_revision=pending_input_revision+1
            WHERE thread_id=? AND last_summarized_message_id IS ? AND pending_input_revision=?`).run(
            input.pending.count, input.pending.tokens, input.pending.count, input.pending.count,
            input.threadId, input.expectedWatermark, input.revision,
          ).changes > 0;
        case 'skip': {
          if (!fenceIsCurrent(db, input.threadId, input.fence)) return false;
          const pending = readState(db, input.threadId);
          if ((pending?.last_summarized_message_id ?? null) !== input.expectedWatermark || (input.settlement && !pending)) return false;
          if (input.backfill && !advanceBackfill(db, owner, input.threadId, input.backfill)) return false;
          if (input.settlement) {
            db.prepare(`UPDATE summary_state SET pending_input_revision=pending_input_revision+1,last_summarized_message_id=?,
              pending_message_count=?,pending_token_count=?,pending_signal_flags=?,carry_over=? WHERE thread_id=?`).run(
              input.settlement.cursor, ...retainCounts(pending, input.settlement.processed, input.settlement.pending), input.threadId,
            );
          }
          return Boolean(input.backfill || input.settlement);
        }
      }
    }).immediate();
  });
}
