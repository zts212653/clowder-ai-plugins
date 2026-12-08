import type {
  CurationConfigResult,
  CurationNativeUsage,
  CurationReadBatch,
  CurationSourcePort,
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

export function createCurationSchedule({ storage, source, owner, assertCurrent, now }: {
  storage: Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'runWrite'>;
  source: CurationSourcePort;
  owner: string;
  assertCurrent(): Promise<void>;
  now(): number;
}) {
  const { db } = storage;
  const active = new Set<string>();
  let preparation: Promise<void> | undefined;

  async function write<T>(fn: () => T, signal?: AbortSignal): Promise<T> {
    return storage.runWrite(async () => {
      signal?.throwIfAborted();
      await assertCurrent();
      signal?.throwIfAborted();
      return fn();
    });
  }

  const maintain = (input: MemoryIndexSummaryMaintain['input'], signal?: AbortSignal) =>
    write(() => maintainSummaryProjection(db, owner, input), signal);
  const summaryState = (threadId: string) =>
    db.prepare('SELECT * FROM summary_state WHERE thread_id=?').get(threadId) as SummaryState | undefined;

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
    });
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

  async function process(thread: CurationThread, preference: Preference, signal?: AbortSignal, history?: HistoricalState, daily = false) {
    const threadId = thread.id;
    if (active.has(threadId)) return false;
    active.add(threadId);
    let attempt: { usage: CurationNativeUsage; messageCount: number; elapsedMs: number } | undefined;
    let committed = false;
    try {
      signal?.throwIfAborted();
      const current = await source.readThread({ threadId });
      if (!current || current.systemKind) return false;
      const setting = await source.readPreference();
      if (!(setting.stored?.enabled ?? setting.defaultEnabled)) return false;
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
        batch = await source.readBatch({ threadId, after, limit: PAGE_SIZE, until: await canonical(history.target) });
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
      const row = db.prepare('SELECT title,summary FROM evidence_docs WHERE anchor=?')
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
        await source.reEmbed({ anchor, text: (row?.title ?? '') + ' ' + result.summary }).catch(() => {});
        await refresh(cursor);
      }
      return committed;
    } finally {
      active.delete(threadId);
      if (attempt) {
        const { usage, elapsedMs, messageCount } = attempt;
        const content = '记忆整理：1 个对话，' + messageCount + ' 条消息。输入 ' +
          (usage.inputTokens ?? '未知') + '，输出 ' + (usage.outputTokens ?? '未知') + '，缓存读取 ' +
          (usage.cacheReadTokens ?? '未知') + ' token；' + elapsedMs + ' ms。' + (committed ? '' : '本次未提交，待重试。');
        await source.publishAttempt({ ...attempt, content, success: committed }).catch(() => {});
      }
    }

    async function refresh(cursor: string) {
      const current = summaryState(threadId);
      if (current?.last_summarized_message_id === cursor) await reconcile(current, preference.startedAt).catch(() => {});
    }
  }

  return {
    async run(kind: 'summary-compact' | 'thread-overview-backfill', preference: Preference, timeZone: string, signal?: AbortSignal) {
      const threads = (await source.listThreads()).filter((thread) => !thread.systemKind);
      const byId = new Map(threads.map((thread) => [thread.id, thread]));
      await prepare(threads, preference, signal);
      let processed = 0;
      if (kind === 'thread-overview-backfill') {
        for (const thread of threads) await initialize(thread, preference, signal);
        const pending = db.prepare(
          'SELECT thread_id AS threadId,backfill_cursor AS cursor,backfill_target AS target FROM thread_curation_state WHERE owner_user_id=? AND backfill_complete=0 ORDER BY backfill_attempt_order,thread_id',
        ).all(owner) as HistoricalState[];
        for (const work of pending.filter((item) => byId.has(item.threadId)).slice(0, 3)) {
          signal?.throwIfAborted();
          if (await process(byId.get(work.threadId)!, preference, signal, work).catch(() => false)) processed++;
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
        const coverage = db.prepare('SELECT backfill_complete AS done FROM thread_curation_state WHERE owner_user_id=? AND thread_id=?')
          .get(owner, thread.id) as { done: number } | undefined;
        if (!coverage?.done || !(await reconcile(item, preference.startedAt, signal))) continue;
        const state = summaryState(thread.id)!;
        const fallback = dailyCurationDue(state, timeZone, now());
        const activity = await source.lastActivity({ threadId: thread.id });
        if (eligible(state, activity, preference.startedAt, now(), fallback)) (fallback ? daily : event).push(thread);
      }
      const events = event.slice(0, 5);
      for (const [index, thread] of [...events, ...daily].entries()) {
        signal?.throwIfAborted();
        if (await process(thread, preference, signal, undefined, index >= events.length).catch(() => false)) processed++;
      }
      return { processed };
    },
  };
}
