import {
  type MemoryRecallTrajectoryListResult,
  type MemoryRecallTrajectorySignalsResult,
  type MemoryRecallTrajectorySourcePort,
  memoryRecallTrajectoryRequest,
} from '@clowder-ai/plugin-memory-contract/recall';
import type Database from 'better-sqlite3';
import type { openMemoryStorage } from '../open-memory-storage.js';

const DEFAULT_THREAD = 'default';
const THREAD_FILTER = '(thread_id IN (SELECT value FROM json_each(?)) OR (? AND thread_id = ?))';

interface TrajectoryRow {
  trajectory_id: string;
  invocation_id: string;
  thread_id: string;
  cat_id: string;
  task_context: string | null;
  search_event_ids_json: string;
  files_read_json: string;
  files_modified_json: string;
  output_verified: number;
  output_verified_signals_json: string;
  total_token_cost: number;
  duration: number;
  created_at: number;
  updated_at: number;
}

async function readTrajectories(
  db: Database.Database,
  source: MemoryRecallTrajectorySourcePort,
  scope: {
    threads: string;
    allowSharedDefault: boolean;
    cutoff: number;
    limit: number;
    oldestFirst?: boolean;
    invocationId?: string;
    catId?: string;
    verified?: boolean;
  },
): Promise<TrajectoryRow[]> {
  const { threads, allowSharedDefault, cutoff, limit, oldestFirst, invocationId, catId, verified } = scope;
  const query = db.prepare(`
    SELECT rowid AS row_order, * FROM task_trajectories WHERE created_at >= ? AND ${THREAD_FILTER}
      ${invocationId ? 'AND invocation_id = ?' : ''} ${catId ? 'AND cat_id = ?' : ''}
      ${verified === undefined ? '' : 'AND output_verified = ?'}
      AND (? IS NULL OR created_at ${oldestFirst ? '>' : '<'} ? OR (created_at = ? AND rowid > ?))
    ORDER BY created_at ${oldestFirst ? 'ASC' : 'DESC'}, rowid ASC
    LIMIT ?
  `);
  const params = [
    cutoff,
    threads,
    allowSharedDefault ? 1 : 0,
    DEFAULT_THREAD,
    ...(invocationId ? [invocationId] : []),
    ...(catId ? [catId] : []),
    ...(verified === undefined ? [] : [verified ? 1 : 0]),
  ];
  const visible: TrajectoryRow[] = [];
  const pageSize = allowSharedDefault ? Math.max(limit, 20) : limit;
  let after: { created_at: number; row_order: number } | undefined;
  while (visible.length < limit) {
    const at = after?.created_at ?? null;
    const rows = query.all(...params, at, at, at, after?.row_order ?? 0, pageSize) as Array<
      TrajectoryRow & { row_order: number }
    >;
    after = rows.at(-1);
    const allowed = await Promise.all(
      rows.map(
        (row) =>
          row.thread_id !== DEFAULT_THREAD ||
          source.isOwnedRecallTrajectoryInvocation({
            threadId: row.thread_id,
            invocationId: row.invocation_id,
          }),
      ),
    );
    visible.push(...rows.filter((_row, index) => allowed[index]).slice(0, limit - visible.length));
    if (rows.length < pageSize || !allowSharedDefault) break;
  }
  return visible;
}

export async function dispatchRecallTrajectory(
  storage: Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'runWrite'>,
  source: MemoryRecallTrajectorySourcePort & { assertCurrent(): Promise<void> },
  input: unknown,
) {
  const request = memoryRecallTrajectoryRequest.parse(input);
  const { db } = storage;
  if (request.operation === 'recall.trajectories.signals') {
    return storage.runWrite(async (): Promise<MemoryRecallTrajectorySignalsResult> => {
      const { threadIds, allowSharedDefault } = await source.admitRecallTrajectory(request);
      await source.assertCurrent();
      const { trajectoryId, signals } = request.input;
      const current = db
        .prepare('SELECT thread_id, invocation_id FROM task_trajectories WHERE trajectory_id = ?')
        .get(trajectoryId) as Pick<TrajectoryRow, 'thread_id' | 'invocation_id'> | undefined;
      if (!current) return { status: 'missing' };
      const visible =
        current.thread_id === DEFAULT_THREAD
          ? allowSharedDefault &&
            (await source.isOwnedRecallTrajectoryInvocation({
              threadId: current.thread_id,
              invocationId: current.invocation_id,
            }))
          : threadIds.includes(current.thread_id);
      if (!visible) return { status: 'missing' };
      await source.assertCurrent();
      const changed = db
        .prepare(`
        UPDATE task_trajectories SET output_verified = 1, output_verified_signals_json = ?, updated_at = ?
        WHERE trajectory_id = ? AND thread_id = ? AND invocation_id = ?
      `)
        .run(JSON.stringify(signals), Date.now(), trajectoryId, current.thread_id, current.invocation_id).changes;
      return changed === 1 ? { status: 'ok', trajectoryId, signals } : { status: 'missing' };
    });
  }

  const { threadIds, allowSharedDefault = false } = await source.admitRecallTrajectory(request);
  await source.assertCurrent();
  const scope = {
    threads: JSON.stringify(threadIds.filter((threadId) => threadId !== DEFAULT_THREAD)),
    allowSharedDefault,
    cutoff: Date.now() - request.input.days * 86_400_000,
  };

  if (request.operation === 'recall.trajectories.list') {
    const rows = await readTrajectories(db, source, { ...scope, ...request.input });
    await source.assertCurrent();
    const trajectories: MemoryRecallTrajectoryListResult['trajectories'] = rows.map((row) => ({
      trajectoryId: row.trajectory_id,
      invocationId: row.invocation_id,
      threadId: row.thread_id,
      catId: row.cat_id,
      taskContext: row.task_context,
      searchEventIds: JSON.parse(row.search_event_ids_json) as string[],
      filesRead: JSON.parse(row.files_read_json) as string[],
      filesModified: JSON.parse(row.files_modified_json) as string[],
      outputVerified: row.output_verified === 1,
      outputVerifiedSignals: JSON.parse(row.output_verified_signals_json) as string[],
      totalTokenCost: row.total_token_cost,
      duration: row.duration,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
    return { trajectories };
  }

  const candidates = await readTrajectories(db, source, { ...scope, limit: 100, oldestFirst: true, verified: false });
  await source.assertCurrent();
  if (candidates.length === 0) return { checked: 0, verified: 0 };
  const invocationSucceeded = db.prepare(`
    SELECT 1 FROM recall_events WHERE invocation_id = ? AND
       (thread_id = ? OR ((thread_id IS NULL OR thread_id = '') AND cat_id = ?))
    LIMIT 1
  `);
  const applyDecision = db.prepare(`
    UPDATE task_trajectories SET output_verified = 1, output_verified_signals_json = ?, updated_at = ?
    WHERE trajectory_id = ? AND thread_id = ? AND invocation_id = ? AND output_verified = 0
  `);
  let verified = 0;
  for (const candidate of candidates) {
    verified += await storage.runWrite(async () => {
      const facts = await source
        .readRecallTrajectoryDecisionFacts({
          threadId: candidate.thread_id,
          invocationId: candidate.invocation_id,
        })
        .catch(() => null);
      await source.assertCurrent();
      if (!facts || (!facts.cvoAccepted && !facts.reviewerApproved)) return 0;
      const signals: string[] = [];
      if (invocationSucceeded.get(candidate.invocation_id, candidate.thread_id, candidate.cat_id))
        signals.push('invocation_succeeded');
      if (facts.cvoAccepted) signals.push('cvo_accepted');
      if (facts.reviewerApproved) signals.push('reviewer_approved');
      return applyDecision.run(
        JSON.stringify(signals),
        Date.now(),
        candidate.trajectory_id,
        candidate.thread_id,
        candidate.invocation_id,
      ).changes;
    });
  }
  return { checked: candidates.length, verified };
}
