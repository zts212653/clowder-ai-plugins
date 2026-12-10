import {
  type MemoryRecallLedgerResult,
  type MemoryRecallLifecycleRequest,
  type MemoryRecallLifecycleSourcePort,
  type MemoryRecallLifecycleThreeAxisResult,
  type MemoryRecallLifecycleTracesResult,
  memoryRecallLifecycleRequest,
} from '@clowder-ai/plugin-memory-contract/recall';
import type { PluginThreadHost } from '@clowder-ai/plugin-sdk';
import type Database from 'better-sqlite3';
import type { MemoryHostPorts } from '../host-port.js';
import { createRecallOwnerThreadScope } from './recall-owner-thread-scope.js';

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

interface LifecycleSource extends MemoryRecallLifecycleSourcePort {
  admitRecallLifecycle(
    request: MemoryRecallLifecycleRequest,
  ): Promise<{ threadIds: string[]; sharedThreadIds?: string[] }>;
  isOwnedInvocation?(threadId: string, invocationId: string): Promise<boolean>;
  assertCurrent(): Promise<void>;
}

export function createOwnedRecallLifecycleSource(
  owner: string,
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  threads: Pick<PluginThreadHost, 'list' | 'invocationBinding'>,
): LifecycleSource | undefined {
  const scope = createRecallOwnerThreadScope(owner, source, threads);
  if (!scope) return undefined;
  return {
    admitRecallLifecycle: scope.list,
    isOwnedInvocation: scope.ownsInvocation,
    assertCurrent: () => source.assertCurrent(),
  };
}

const OWNED_RECALL = `EXISTS (
  SELECT 1 FROM json_each(@sharedInvocations) p
  WHERE json_extract(p.value, '$[0]') = r.thread_id AND json_extract(p.value, '$[1]') = r.invocation_id
)`;
const TRACE_LINEAGE = `r.thread_id = t.thread_id AND (
  (t.recall_id = r.recall_id AND (t.source_event_id IS NULL OR t.source_event_id = r.source_event_id))
  OR (t.recall_id IS NULL AND t.source_event_id = r.source_event_id)
)`;
const RECALL_SCOPE = `(r.thread_id IN (SELECT value FROM json_each(@threadIds)) OR ${OWNED_RECALL})`;
const TRACE_SCOPE = `(t.thread_id IN (SELECT value FROM json_each(@threadIds))
  OR EXISTS (SELECT 1 FROM recall_events r WHERE ${TRACE_LINEAGE} AND ${OWNED_RECALL}))`;

/** These traces stay in the lifecycle read view and never enter evidence indexing. */
export async function dispatchRecallLifecycle(db: Database.Database, source: LifecycleSource, input: unknown) {
  const request = memoryRecallLifecycleRequest.parse(input);
  const { threadIds, sharedThreadIds = [] } = await source.admitRecallLifecycle(request);
  await source.assertCurrent();

  const { days } = request.input;
  const to = Date.now();
  const from = to - days * 86_400_000;
  const window = { days, from, to };
  const sharedInvocations: Array<[string, string]> = [];
  const isOwned = source.isOwnedInvocation?.bind(source);
  if (isOwned && sharedThreadIds.length > 0) {
    const pairs = db
      .prepare<
        {
          sharedThreadIds: string;
          from: number;
          to: number;
        },
        { threadId: string; invocationId: string }
      >(`
      SELECT DISTINCT r.thread_id AS threadId, r.invocation_id AS invocationId
      FROM recall_events r
      WHERE r.thread_id IN (SELECT value FROM json_each(@sharedThreadIds))
        AND COALESCE(r.invocation_id, '') != ''
        AND (r.timestamp >= @from${
          request.operation === 'recall.ledger'
            ? ''
            : `
          OR EXISTS (
            SELECT 1 FROM lifecycle_traces t
            WHERE t.observed_at >= @from AND t.observed_at < @to AND ${TRACE_LINEAGE}
          )`
        })
    `)
      .all({ sharedThreadIds: JSON.stringify(sharedThreadIds), from, to });
    for (let offset = 0; offset < pairs.length; offset += 16) {
      const page = pairs.slice(offset, offset + 16);
      const proofs = await Promise.all(page.map(({ threadId, invocationId }) => isOwned(threadId, invocationId)));
      await source.assertCurrent();
      sharedInvocations.push(
        ...page.flatMap(
          ({ threadId, invocationId }, index): Array<[string, string]> =>
            proofs[index] ? [[threadId, invocationId]] : [],
        ),
      );
    }
  }
  const scope = {
    threadIds: JSON.stringify(threadIds),
    sharedInvocations: JSON.stringify(sharedInvocations),
    from,
    to,
  };
  const empty = threadIds.length === 0 && sharedInvocations.length === 0;
  if (request.operation === 'recall.ledger') {
    const rows = empty
      ? []
      : (db
          .prepare(`
      SELECT source, COALESCE(push_surface, tool_name) AS surface,
        COUNT(*) AS presented, SUM(inspected) AS inspected,
        SUM(CASE WHEN outcome = 'used' THEN 1 ELSE 0 END) AS used
      FROM recall_events r WHERE timestamp >= @from AND ${RECALL_SCOPE}
      GROUP BY source, COALESCE(push_surface, tool_name) ORDER BY source DESC, presented DESC
    `)
          .all(scope) as MemoryRecallLedgerResult['rows']);
    return { ...window, rows };
  }

  if (request.operation === 'recall.lifecycle.three_axis') {
    const snapshot = (reason: string): MemoryRecallLifecycleThreeAxisResult => ({
      ...window,
      harmfulConsumption: { value: 0, maturity: 'no-data', reason },
      unmetDemandLowerBound: { value: 0, maturity: 'no-data', reason },
      attentionCost: { value: 0, maturity: 'no-data', reason },
    });
    if (empty) return snapshot('无可访问的 thread。');
    try {
      const trace = db
        .prepare(`
        SELECT COUNT(CASE WHEN kind = 'harmful_consumption' THEN 1 END) AS harmful,
          COUNT(CASE WHEN kind = 'unmet_demand' AND category = 'true_zero' THEN 1 END) AS unmet
        FROM lifecycle_traces t WHERE observed_at >= @from AND observed_at < @to AND ${TRACE_SCOPE}
          AND kind IN ('harmful_consumption', 'unmet_demand')
      `)
        .get(scope) as { harmful: number; unmet: number };
      const attention = db
        .prepare(`
        SELECT COUNT(CASE WHEN outcome = 'ignored' THEN 1 END) AS ignored, COUNT(*) AS total
        FROM recall_events r WHERE timestamp >= @from AND timestamp < @to AND ${RECALL_SCOPE}
      `)
        .get(scope) as { ignored: number; total: number };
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
    if (empty) return { ...window, events: [] };
    const { targetAnchor, limit } = request.input;
    try {
      const rows = db
        .prepare(`
        SELECT trace_id, target_anchor, claim_kind, check_source, observed_at, verdict, payload_json
        FROM lifecycle_traces t WHERE kind = 'verification' AND observed_at >= @from AND observed_at < @to
          AND ${TRACE_SCOPE}${targetAnchor ? ' AND target_anchor = @targetAnchor' : ''}
        ORDER BY observed_at DESC LIMIT @limit
      `)
        .all({ ...scope, targetAnchor, limit }) as Array<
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

  if (empty) return { ...window, traces: [] };
  const { kind, category, sourceFamily, limit } = request.input;
  try {
    const rows = db
      .prepare(`
      SELECT * FROM lifecycle_traces t WHERE observed_at >= @from AND observed_at < @to AND ${TRACE_SCOPE}
      ${kind ? ' AND kind = @kind' : ''}${category ? ' AND category = @category' : ''}${sourceFamily ? ' AND source_family = @sourceFamily' : ''}
      ORDER BY observed_at DESC LIMIT @limit
    `)
      .all({ ...scope, kind, category, sourceFamily, limit }) as TraceRow[];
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
