import {
  type MemoryRecallTrajectoryListResult,
  type MemoryRecallTrajectorySignalsResult,
  type MemoryRecallTrajectorySourcePort,
  memoryRecallTrajectoryRequest,
} from '@clowder-ai/plugin-memory-contract/recall';
import type { PluginMessagingHost, PluginThreadHost } from '@clowder-ai/plugin-sdk';
import type Database from 'better-sqlite3';
import type { MemoryHostPorts } from '../host-port.js';
import type { openMemoryStorage } from '../open-memory-storage.js';
import { createRecallOwnerThreadScope } from './recall-owner-thread-scope.js';
import { readRecallDecisionFacts } from './recall-trajectory-approval.js';

const DEFAULT_THREAD = 'default';

interface TrajectorySource extends MemoryRecallTrajectorySourcePort {
  admitRecallTrajectory(request: Parameters<MemoryRecallTrajectorySourcePort['admitRecallTrajectory']>[0]): Promise<{
    threadIds: string[];
    allowSharedDefault?: boolean;
    sharedThreadIds?: string[];
  }>;
  assertCurrent(): Promise<void>;
}

export function createOwnedRecallTrajectorySource(
  owner: string,
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  threads: Pick<PluginThreadHost, 'get' | 'list' | 'readMessages' | 'invocationBinding'>,
  messaging: Pick<PluginMessagingHost, 'get'>,
): TrajectorySource | undefined {
  const scope = createRecallOwnerThreadScope(owner, source, threads);
  if (!scope) return undefined;
  return {
    admitRecallTrajectory: scope.list,
    isOwnedRecallTrajectoryInvocation: ({ threadId, invocationId }) => scope.ownsInvocation(threadId, invocationId),
    async readRecallTrajectoryDecisionFacts({ threadId, invocationId }) {
      const thread = await threads.get(threadId);
      if (
        !thread ||
        !(
          thread.createdBy === owner ||
          (thread.createdBy === 'system' && (await scope.ownsInvocation(threadId, invocationId)))
        )
      )
        return null;
      const messages = await threads.readMessages(threadId, { limit: 50 });
      return readRecallDecisionFacts(messages, messaging, owner, threadId, () => source.assertCurrent());
    },
    assertCurrent: () => source.assertCurrent(),
  };
}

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
  source: TrajectorySource,
  scope: {
    threadIds: string[];
    shared: Set<string>;
    cutoff: number;
    limit: number;
    oldestFirst?: boolean;
    invocationId?: string;
    catId?: string;
    verified?: boolean;
  },
): Promise<TrajectoryRow[]> {
  const { threadIds, shared, cutoff, limit, oldestFirst, invocationId, catId, verified } = scope;
  const query = db.prepare(`
    SELECT rowid AS row_order, * FROM task_trajectories WHERE created_at >= ? AND (
      thread_id IN (SELECT value FROM json_each(?)) OR thread_id IN (SELECT value FROM json_each(?))
    )
      ${invocationId ? 'AND invocation_id = ?' : ''} ${catId ? 'AND cat_id = ?' : ''}
      ${verified === undefined ? '' : 'AND output_verified = ?'}
      AND (? IS NULL OR created_at ${oldestFirst ? '>' : '<'} ? OR (created_at = ? AND rowid > ?))
    ORDER BY created_at ${oldestFirst ? 'ASC' : 'DESC'}, rowid ASC
    LIMIT ?
  `);
  const params = [
    cutoff,
    JSON.stringify(threadIds),
    JSON.stringify([...shared]),
    ...(invocationId ? [invocationId] : []),
    ...(catId ? [catId] : []),
    ...(verified === undefined ? [] : [verified ? 1 : 0]),
  ];
  const visible: TrajectoryRow[] = [];
  const pageSize = shared.size > 0 ? Math.max(limit, 20) : limit;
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
          !shared.has(row.thread_id) ||
          source.isOwnedRecallTrajectoryInvocation({
            threadId: row.thread_id,
            invocationId: row.invocation_id,
          }),
      ),
    );
    await source.assertCurrent();
    visible.push(...rows.filter((_row, index) => allowed[index]).slice(0, limit - visible.length));
    if (rows.length < pageSize || shared.size === 0) break;
  }
  return visible;
}

export async function dispatchRecallTrajectory(
  storage: Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'runWrite'>,
  source: TrajectorySource,
  input: unknown,
) {
  const request = memoryRecallTrajectoryRequest.parse(input);
  const { db } = storage;
  if (request.operation === 'recall.trajectories.signals') {
    return storage.runWrite(async (): Promise<MemoryRecallTrajectorySignalsResult> => {
      const { threadIds, sharedThreadIds = [], allowSharedDefault } = await source.admitRecallTrajectory(request);
      await source.assertCurrent();
      const { trajectoryId, signals } = request.input;
      const current = db
        .prepare('SELECT thread_id, invocation_id FROM task_trajectories WHERE trajectory_id = ?')
        .get(trajectoryId) as Pick<TrajectoryRow, 'thread_id' | 'invocation_id'> | undefined;
      if (!current) return { status: 'missing' };
      const shared =
        sharedThreadIds.includes(current.thread_id) || (allowSharedDefault && current.thread_id === DEFAULT_THREAD);
      const visible = shared
        ? await source.isOwnedRecallTrajectoryInvocation({
            threadId: current.thread_id,
            invocationId: current.invocation_id,
          })
        : current.thread_id !== DEFAULT_THREAD && threadIds.includes(current.thread_id);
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

  const { threadIds, sharedThreadIds = [], allowSharedDefault = false } = await source.admitRecallTrajectory(request);
  await source.assertCurrent();
  const scope = {
    threadIds: threadIds.filter((threadId) => threadId !== DEFAULT_THREAD),
    shared: new Set(allowSharedDefault ? [...sharedThreadIds, DEFAULT_THREAD] : sharedThreadIds),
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
