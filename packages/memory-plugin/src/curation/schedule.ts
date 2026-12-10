import { threadRecallDocumentGuard } from '../message-search/thread-recall-read-boundary.js';
import type { CurationRuntimeSource } from './history-source.js';
import type { PluginScheduledActionContext } from '@clowder-ai/plugin-sdk';
import type {
  CurationConfigResult,
  CurationNativeUsage,
  CurationReadBatch,
  CurationThread,
} from '@clowder-ai/plugin-memory-contract/curation';
import {
  type MemoryIndexSummaryMaintain,
  memoryIndexSummarySessionResult,
} from '@clowder-ai/plugin-memory-contract/maintenance';
import {
  maintainSummaryProjection,
  writeSummaryProjection,
} from '@clowder-ai/plugin-memory-contract/summary-writes';
import type { openMemoryStorage } from '../open-memory-storage.js';
import { createCurationAttemptLedger } from './attempt-usage.js';
import { reEmbedCurationDocument } from './document-embedding.js';
import { generateLunaOverview, LUNA_CURATION_PROMPT_VERSION } from './luna.js';
import { dailyCurationDue, eligible, inputSettlement, pendingAmounts } from './schedule-input.js';

interface SummaryState {
  thread_id: string;
  last_summarized_message_id: string | null;
  pending_message_count: number;
  pending_token_count: number;
  pending_signal_flags: number;
  pending_input_revision: number;
  carry_over: number;
  last_abstractive_at: string | null;
}

interface HistoricalState {
  threadId: string;
  cursor: string | null;
  target: string | null;
}

type Preference = Pick<CurationConfigResult, 'startedAt' | 'curatorCatId'>;
const PAGE_SIZE = 200;
const RECOVERY_THREADS_PER_TICK = 24;

export function createCurationSchedule({ storage, source, owner, now, isEnabled }: {
  storage: Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'runWrite'>;
  source: CurationRuntimeSource;
  owner: string;
  now(): number;
  isEnabled(): boolean;
}) {
  const { db } = storage;
  const recordAttempt = createCurationAttemptLedger(storage, owner);
  const active = new Set<string>();
  let preparation: Promise<void> | undefined;
  let recoveryAfter = '';
  let recovering = false;
  let nextLiveThreadId: string | undefined;

  async function write<T>(fn: () => T, signal?: AbortSignal): Promise<T> {
    return storage.runWrite(() => {
      signal?.throwIfAborted();
      return fn();
    });
  }

  const maintain = (input: MemoryIndexSummaryMaintain['input'], signal?: AbortSignal) =>
    write(() => maintainSummaryProjection(db, owner, input), signal);
  const summaryState = (threadId: string) =>
    db.prepare('SELECT * FROM summary_state WHERE thread_id=?').get(threadId) as SummaryState | undefined;

  const readCoverage = (threadId: string) =>
    db.prepare('SELECT backfill_complete AS done FROM thread_curation_state WHERE owner_user_id=? AND thread_id=?')
      .get(owner, threadId) as { done: number } | undefined;

  function fenceOf(threadId: string) {
    const rows = db.prepare(
      'SELECT lease_id AS id,state,committed_at AS committedAt FROM message_recall_index_suppressions WHERE doc_anchor=? ORDER BY passage_id,lease_id',
    ).all('thread-' + threadId) as { id: string; state: 'prepared' | 'committed'; committedAt: string | null }[];
    return {
      preparedCount: rows.filter((row) => row.state === 'prepared').length,
      committedEpoch: rows.filter((row) => row.state === 'committed')
        .map(({ id, committedAt }) => id + ':' + (committedAt ?? '')).join('|'),
    };
  }

  async function reconcile(state: SummaryState, startedAt: number | null, signal?: AbortSignal) {
    const threadId = state.thread_id;
    const fence = fenceOf(threadId);
    if (fence.preparedCount) return null;
    const batch = await source.readBatch({
      threadId, after: state.last_summarized_message_id, limit: PAGE_SIZE, startedAt: startedAt ?? undefined,
    }, signal);
    const applied = await maintain({
      kind: 'reconcile',
      threadId,
      expectedWatermark: state.last_summarized_message_id,
      revision: state.pending_input_revision,
      fence,
      pending: pendingAmounts(batch.scannedMessages, batch.scanIncomplete),
    }, signal);
    return applied ? { batch, fence } : null;
  }

  async function initialize(thread: CurationThread, preference: Preference, signal?: AbortSignal) {
    if (db.prepare('SELECT 1 FROM thread_curation_state WHERE owner_user_id=? AND thread_id=?').get(owner, thread.id))
      return;
    const target = await source.latestCursor({ threadId: thread.id });
    await maintain({
      kind: 'backfill-init',
      threadId: thread.id,
      target,
      complete: !target || (preference.startedAt !== null && thread.createdAt >= preference.startedAt),
    }, signal);
  }

  async function recoverPending(threads: readonly CurationThread[], preference: Preference, signal?: AbortSignal) {
    if (recovering || preference.startedAt === null || !threads.length) return;
    recovering = true;
    try {
      // Redis message cursors stay canonical while the Plugin is disabled. Refill
      // missing scheduling hints with bounded metadata reads before live paging.
      const ordered = [...threads].sort((a, b) => (a.id < b.id ? -1 : 1));
      const start = ordered.findIndex((thread) => thread.id > recoveryAfter);
      const window = (start > 0 ? [...ordered.slice(start), ...ordered.slice(0, start)] : ordered)
        .slice(0, RECOVERY_THREADS_PER_TICK);
      for (const thread of window) {
        signal?.throwIfAborted();
        recoveryAfter = thread.id;
        const coverage = readCoverage(thread.id);
        if (!coverage?.done) continue;
        const state = summaryState(thread.id);
        const document = db.prepare('SELECT 1 FROM evidence_docs WHERE anchor=?').get('thread-' + thread.id);
        if (document && (state?.pending_message_count ?? 0) > 0) continue;
        const at = await source.lastActivity({ threadId: thread.id }).catch(() => null);
        signal?.throwIfAborted();
        if (at === null || at < preference.startedAt) continue;
        const latest = await source.latestCursor({ threadId: thread.id }).catch(() => null);
        signal?.throwIfAborted();
        if (!latest) continue;
        const expected = state?.last_summarized_message_id ?? null;
        if (expected) {
          const canonical = async (cursor: string) => cursor.startsWith('v2:')
            ? cursor
            : source.canonicalizeCursor({ threadId: thread.id, cursor });
          const [head, saved] = await Promise.all([canonical(latest), canonical(expected)]);
          if (!head || !saved || head <= saved) continue;
        }
        await write(() => {
          maintainSummaryProjection(db, owner, {
            kind: 'ensure-document',
            threadId: thread.id,
            title: thread.title,
            now: new Date(now()).toISOString(),
          });
          db.prepare(
            'INSERT INTO summary_state(thread_id,pending_message_count,pending_input_revision) VALUES(?,1,1) ' +
            'ON CONFLICT(thread_id) DO UPDATE SET pending_message_count=1,pending_input_revision=pending_input_revision+1 ' +
            'WHERE last_summarized_message_id IS ? AND pending_message_count=0',
          ).run(thread.id, expected);
        }, signal);
      }
    } finally {
      recovering = false;
    }
  }

  async function prepare(threads: readonly CurationThread[], preference: Preference, signal?: AbortSignal) {
    preparation ??= (async () => {
      await source.operationsThread({ ensure: true });
      for (const thread of threads) await initialize(thread, preference, signal);
      await maintain({ kind: 'mark-dirty' }, signal);
    })().catch((error: unknown) => {
      preparation = undefined;
      throw error;
    });
    await preparation;
  }

  async function process(thread: CurationThread, preference: Preference, occurrence: PluginScheduledActionContext, history?: HistoricalState, daily = false) {
    const threadId = thread.id;
    const { signal, schedule } = occurrence;
    if (active.has(threadId)) return false;
    active.add(threadId);
    let attempt: { usage: CurationNativeUsage; messageCount: number; elapsedMs: number } | undefined;
    let committed = false;
    try {
      signal?.throwIfAborted();
      const current = await source.readThread({ threadId });
      if (!current || current.systemKind) return false;
      if (!isEnabled()) return false;
      const state = summaryState(threadId);
      const expectedWatermark = state?.last_summarized_message_id ?? null;
      let after = expectedWatermark;
      let fence = fenceOf(threadId);
      let batch: CurationReadBatch;
      let canonicalWatermark = expectedWatermark;
      if (history) {
        if (!(await maintain({ kind: 'backfill-attempt', threadId, cursor: history.cursor }, signal))) return false;
        if (fence.preparedCount) return false;
        const canonical = async (cursor: string | null) => {
          if (!cursor || cursor.startsWith('v2:')) return cursor;
          const proven = await source.canonicalizeCursor({ threadId, cursor });
          if (!proven?.startsWith('v2:')) throw new Error('historical_summary_position_unresolved');
          return proven;
        };
        after = await canonical(history.cursor);
        canonicalWatermark = await canonical(expectedWatermark);
        batch = await source.readBatch({ threadId, after, limit: PAGE_SIZE, until: await canonical(history.target) }, signal);
        await maintain({
          kind: 'ensure-document', threadId, title: current.title, now: new Date(now()).toISOString(),
        }, signal);
      } else {
        if (!state) return false;
        const proof = await reconcile(state, preference.startedAt, signal);
        if (!proof) return false;
        const live = summaryState(threadId)!;
        if (!eligible(live, await source.lastActivity({ threadId }), preference.startedAt, now(), daily)) return false;
        ({ fence, batch } = proof);
      }
      const anchor = 'thread-' + threadId;
      const row = db.prepare(`SELECT title,summary FROM evidence_docs WHERE anchor=?${threadRecallDocumentGuard(db, 'evidence_docs.anchor')}`)
        .get(anchor) as { title: string; summary: string | null } | undefined;
      const previousSummary = row?.summary ?? null;
      if (batch.messages.length === 0) {
        const settlement = !history || state ? inputSettlement(batch, 0, history ? canonicalWatermark : undefined) : null;
        const cursor = batch.scannedMessages.at(-1)?.cursor ?? history?.cursor ?? null;
        if (!history && !settlement) return false;
        committed = Boolean(await maintain({
          kind: 'skip',
          threadId,
          expectedWatermark,
          fence,
          settlement,
          ...(history ? { backfill: { expectedCursor: history.cursor, cursor, complete: !batch.scanIncomplete } } : {}),
        }, signal));
        if (committed && !history && settlement) await refresh(settlement.cursor);
        return committed;
      }
      const result = await generateLunaOverview({
        db,
        owner,
        source,
        curatorCatId: preference.curatorCatId,
        threadId,
        previousSummary,
        messages: batch.messages,
        takeSession: async () => memoryIndexSummarySessionResult.parse(await maintain({
          kind: 'take-session', threadId,
        }, signal)),
        now,
        reportUsage: (usage) => { attempt = usage; },
        signal,
      });
      signal?.throwIfAborted();
      if (!result) return false;
      const liveThread = await source.readThread({ threadId });
      if (!liveThread || liveThread.systemKind) return false;
      const covered = result.segment.messageCount;
      const prefix = inputSettlement(batch, covered);
      if (!prefix) return false;
      const settlement = history ? inputSettlement(batch, covered, canonicalWatermark) : prefix;
      const cursor = history && canonicalWatermark && canonicalWatermark > prefix.cursor ? canonicalWatermark : prefix.cursor;
      committed = (await write(() => writeSummaryProjection(db, owner, {
        threadId,
        cursor,
        now: new Date(now()).toISOString(),
        mergedSummary: result.summary,
        expectedSummary: previousSummary,
        expectedWatermark,
        fence,
        totalTokens: result.summary.length / 4,
        processed: settlement?.processed ?? { count: 0, tokens: 0 },
        pending: settlement?.pending ?? { count: 0, tokens: 0 },
        ...(history ? {
          backfill: {
            expectedCursor: history.cursor,
            cursor: prefix.cursor,
            complete: covered === batch.messages.length && !batch.scanIncomplete,
          },
        } : {}),
        segments: [result.segment],
        modelId: result.modelId,
        promptVersion: LUNA_CURATION_PROMPT_VERSION,
        curationState: result.curationState,
      }), signal)).committed;
      if (committed && !history) {
        await reEmbedCurationDocument(storage, source, { anchor, text: (row?.title ?? '') + ' ' + result.summary }, signal)
          .catch(() => {});
        await refresh(cursor);
      }
      return committed;
    } finally {
      active.delete(threadId);
      const finished = attempt;
      if (finished) {
        await recordAttempt({
          ...finished,
          occurrenceId: schedule.occurrenceId,
          sourceThreadId: threadId,
          success: committed,
        }).then(({ id, content }) =>
          source.publishAttempt({ ...finished, attemptId: id, content, success: committed }),
        ).catch(() => {});
      }
    }

    async function refresh(cursor: string) {
      const current = summaryState(threadId);
      if (current?.last_summarized_message_id === cursor) await reconcile(current, preference.startedAt).catch(() => {});
    }
  }

  return {
    async run(
      kind: 'summary-compact' | 'thread-overview-backfill',
      preference: Preference,
      occurrence: PluginScheduledActionContext,
    ) {
      const { signal, schedule: { timeZone } } = occurrence;
      const threads = (await source.listThreads('ordinary', signal)).filter((thread) => !thread.systemKind);
      const byId = new Map(threads.map((thread) => [thread.id, thread]));
      await prepare(threads, preference, signal);
      await recoverPending(threads, preference, signal);
      let processed = 0;
      if (kind === 'thread-overview-backfill') {
        for (const thread of threads) await initialize(thread, preference, signal);
        const pending = db.prepare(
          'SELECT thread_id AS threadId,backfill_cursor AS cursor,backfill_target AS target FROM thread_curation_state WHERE owner_user_id=? AND backfill_complete=0 ORDER BY backfill_attempt_order,thread_id',
        ).all(owner) as HistoricalState[];
        for (const work of pending.filter((item) => byId.has(item.threadId)).slice(0, 3)) {
          signal?.throwIfAborted();
          if (await process(byId.get(work.threadId)!, preference, occurrence, work).catch(() => false)) processed++;
        }
        return { processed };
      }
      const pending = db.prepare('SELECT * FROM summary_state WHERE pending_message_count>0').all() as SummaryState[];
      const event: CurationThread[] = [];
      const daily: CurationThread[] = [];
      for (const item of pending) {
        const thread = byId.get(item.thread_id);
        if (!thread) continue;
        signal?.throwIfAborted();
        await initialize(thread, preference, signal);
        const coverage = readCoverage(thread.id);
        if (!coverage?.done || !(await reconcile(item, preference.startedAt, signal))) continue;
        const state = summaryState(thread.id)!;
        const fallback = dailyCurationDue(state, timeZone, now());
        const activity = await source.lastActivity({ threadId: thread.id });
        if (eligible(state, activity, preference.startedAt, now(), fallback)) (fallback ? daily : event).push(thread);
      }
      const live = [
        ...event.map((thread) => ({ thread, daily: false })),
        ...daily.map((thread) => ({ thread, daily: true })),
      ];
      const resume = live.findIndex(({ thread }) => thread.id === nextLiveThreadId);
      const ordered = resume > 0 ? [...live.slice(resume), ...live.slice(0, resume)] : live;
      let eventBudget = 5;
      for (const [index, item] of ordered.entries()) {
        signal?.throwIfAborted();
        if (!item.daily && eventBudget-- <= 0) continue;
        // The generic scheduler caps the occurrence. Advance the next subject
        // before waiting on one provider so slower subjects cannot monopolize it.
        nextLiveThreadId = ordered[(index + 1) % ordered.length].thread.id;
        if (await process(item.thread, preference, occurrence, undefined, item.daily).catch(() => false)) processed++;
        signal?.throwIfAborted();
      }
      nextLiveThreadId = undefined;
      return { processed };
    },
  };
}
