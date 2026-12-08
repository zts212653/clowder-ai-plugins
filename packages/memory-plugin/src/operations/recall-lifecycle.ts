import {
  type MemoryRecallLedgerResult,
  type MemoryRecallLifecycleSourcePort,
  type MemoryRecallLifecycleThreeAxisResult,
  type MemoryRecallLifecycleTracesResult,
  memoryRecallLifecycleRequest,
} from '@clowder-ai/plugin-memory-contract/recall';
import type Database from 'better-sqlite3';

interface TraceRow {
  trace_id: string;
  kind: string;
  category: string | null;
  source_family: string;
  recall_id: string | null;
  source_event_id: string | null;
  thread_id: string | null;
  target_anchor: string | null;
  query_text: string | null;
  claim_kind: string | null;
  check_source: string | null;
  verdict: string | null;
  payload_json: string;
  observed_at: number;
  created_at: string;
}

const THREAD_FILTER = 'thread_id IN (SELECT value FROM json_each(?))';

/** These traces stay in the lifecycle read view and never enter evidence indexing. */
export async function dispatchRecallLifecycle(
  db: Database.Database,
  source: MemoryRecallLifecycleSourcePort & { assertCurrent(): Promise<void> },
  input: unknown,
) {
  const request = memoryRecallLifecycleRequest.parse(input);
  const { threadIds } = await source.admitRecallLifecycle(request);
  await source.assertCurrent();

  const { days } = request.input;
  const to = Date.now();
  const from = to - days * 86_400_000;
  const window = { days, from, to };
  const threads = JSON.stringify(threadIds);
  if (request.operation === 'recall.ledger') {
    const rows =
      threadIds.length === 0
        ? []
        : (db
            .prepare(`
      SELECT source, COALESCE(push_surface, tool_name) AS surface,
        COUNT(*) AS presented, SUM(inspected) AS inspected,
        SUM(CASE WHEN outcome = 'used' THEN 1 ELSE 0 END) AS used
      FROM recall_events WHERE timestamp >= ? AND ${THREAD_FILTER}
      GROUP BY source, COALESCE(push_surface, tool_name) ORDER BY source DESC, presented DESC
    `)
            .all(from, threads) as MemoryRecallLedgerResult['rows']);
    return { ...window, rows };
  }

  if (request.operation === 'recall.lifecycle.three_axis') {
    const snapshot = (reason: string): MemoryRecallLifecycleThreeAxisResult => ({
      ...window,
      harmfulConsumption: { value: 0, maturity: 'no-data', reason },
      unmetDemandLowerBound: { value: 0, maturity: 'no-data', reason },
      attentionCost: { value: 0, maturity: 'no-data', reason },
    });
    if (threadIds.length === 0) return snapshot('无可访问的 thread。');
    try {
      const trace = db
        .prepare(`
        SELECT COUNT(CASE WHEN kind = 'harmful_consumption' THEN 1 END) AS harmful,
          COUNT(CASE WHEN kind = 'unmet_demand' AND category = 'true_zero' THEN 1 END) AS unmet
        FROM lifecycle_traces WHERE observed_at >= ? AND observed_at < ? AND ${THREAD_FILTER}
          AND kind IN ('harmful_consumption', 'unmet_demand')
      `)
        .get(from, to, threads) as { harmful: number; unmet: number };
      const attention = db
        .prepare(`
        SELECT COUNT(CASE WHEN outcome = 'ignored' THEN 1 END) AS ignored, COUNT(*) AS total
        FROM recall_events WHERE timestamp >= ? AND timestamp < ? AND ${THREAD_FILTER}
      `)
        .get(from, to, threads) as { ignored: number; total: number };
      return {
        ...window,
        harmfulConsumption: {
          value: trace.harmful,
          maturity: trace.harmful ? 'measured' : 'no-data',
          reason: trace.harmful
            ? null
            : 'Phase C 刚落地，尚无有害消费观测事件。不代表没有有害消费——只代表检测器还没有上报。',
        },
        unmetDemandLowerBound: {
          value: trace.unmet,
          maturity: trace.unmet ? 'lower-bound' : 'no-data',
          reason: trace.unmet
            ? '该读数是下界：仅计 F200 观测到的 resultCount=0 事件，不含猫未发起的查询。'
            : '该窗口无 true-zero 观测。不代表没有错失需求——仅代表观测到的零结果查询为零。',
        },
        attentionCost: {
          value: attention.ignored,
          maturity: attention.total ? 'measured' : 'no-data',
          reason: attention.total ? null : '该窗口无 recall 事件记录。',
        },
      } satisfies MemoryRecallLifecycleThreeAxisResult;
    } catch {
      return snapshot('lifecycle_traces 表尚未初始化。');
    }
  }

  if (request.operation === 'recall.lifecycle.verification_events') {
    if (threadIds.length === 0) return { ...window, events: [] };
    const { targetAnchor, limit } = request.input;
    try {
      const rows = db
        .prepare(`
        SELECT trace_id, target_anchor, claim_kind, check_source, observed_at, verdict, payload_json
        FROM lifecycle_traces WHERE kind = 'verification' AND observed_at >= ? AND observed_at < ?
          AND ${THREAD_FILTER}${targetAnchor ? ' AND target_anchor = ?' : ''}
        ORDER BY observed_at DESC LIMIT ?
      `)
        .all(from, to, threads, ...(targetAnchor ? [targetAnchor] : []), limit) as Array<
        Pick<
          TraceRow,
          'trace_id' | 'target_anchor' | 'claim_kind' | 'check_source' | 'observed_at' | 'verdict' | 'payload_json'
        >
      >;
      return {
        ...window,
        events: rows.map((row) => ({
          eventId: row.trace_id,
          target: row.target_anchor,
          claimKind: row.claim_kind,
          checkSource: row.check_source,
          observedAt: row.observed_at,
          verdict: row.verdict,
          ...(row.payload_json !== '{}' ? { evidence: JSON.parse(row.payload_json) as unknown } : {}),
        })),
      };
    } catch {
      return { ...window, events: [] };
    }
  }

  if (threadIds.length === 0) return { ...window, traces: [] };
  const { kind, category, sourceFamily, limit } = request.input;
  try {
    const rows = db
      .prepare(`
      SELECT * FROM lifecycle_traces WHERE observed_at >= ? AND observed_at < ? AND ${THREAD_FILTER}
      ${kind ? ' AND kind = ?' : ''}${category ? ' AND category = ?' : ''}${sourceFamily ? ' AND source_family = ?' : ''}
      ORDER BY observed_at DESC LIMIT ?
    `)
      .all(from, to, threads, ...[kind, category, sourceFamily].filter((value) => value), limit) as TraceRow[];
    const traces: MemoryRecallLifecycleTracesResult['traces'] = rows.map((row) => ({
      traceId: row.trace_id,
      kind: row.kind,
      category: row.category,
      sourceFamily: row.source_family,
      recallId: row.recall_id,
      sourceEventId: row.source_event_id,
      threadId: row.thread_id,
      targetAnchor: row.target_anchor,
      queryText: row.query_text,
      claimKind: row.claim_kind,
      checkSource: row.check_source,
      verdict: row.verdict,
      payload: JSON.parse(row.payload_json) as unknown,
      observedAt: row.observed_at,
      createdAt: row.created_at,
    }));
    return { ...window, traces };
  } catch {
    return { ...window, traces: [] };
  }
}
