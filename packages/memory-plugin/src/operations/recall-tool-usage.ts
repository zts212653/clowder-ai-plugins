import { setImmediate } from 'node:timers/promises';
import {
  type MemoryRecallToolUsageResult,
  memoryRecallToolUsageRequest,
} from '@clowder-ai/plugin-memory-contract/recall';
import type { PluginActionContext } from '@clowder-ai/plugin-sdk';
import type Database from 'better-sqlite3';
import { z } from 'zod';

const count = z.number().int().nonnegative();
const sourceFunnel = z.object({ probed: count, added: count, deduped: count });
const hintTarget = z.union([
  z.object({ kind: z.literal('thread'), threadId: z.string().min(1) }),
  z.object({ kind: z.literal('doc'), sourcePath: z.string(), anchor: z.string().min(1).optional() })
    .refine(({ sourcePath, anchor }) => sourcePath.length > 0 || anchor !== undefined),
]);
const expansionOutcome = z.object({
  schemaVersion: z.literal(1),
  cohort: z.literal('natural_topk'),
  sourceRevision: z.literal('f332-discovery-v1'),
  gateReason: z.enum([
    'eligible', 'opt_out', 'exact_thread_filter', 'no_results', 'store_unsupported',
    'expansion_error', 'search_error', 'transport_error',
  ]),
  eligible: z.boolean(),
  attempted: z.boolean(),
  followupWindow: z.object({ maxToolDistance: z.literal(20), maxWallClockMs: z.literal(300_000) }),
  keyword: sourceFunnel,
  sourceThread: sourceFunnel,
  conventionEdge: z.object({ attempted: z.boolean(), added: count, deduped: count, staleSkipped: count }),
  presented: count.min(1),
  hints: z.object({ anchor: z.string().min(1), targetRef: hintTarget }).array().max(9),
  followed: count,
  used: count,
}).refine((row) => {
  const eligible = row.gateReason === 'eligible' || row.gateReason === 'expansion_error';
  const buckets = row.keyword.added + row.sourceThread.added + row.conventionEdge.added;
  const uniqueHints = new Set(row.hints.map(({ anchor }) => anchor.toLowerCase())).size;
  return row.eligible === eligible && row.attempted === eligible &&
    row.presented === buckets && row.presented === row.hints.length && row.presented === uniqueHints &&
    row.used <= row.followed && row.followed <= row.presented;
});

function readOutcome(text: string) {
  try {
    return expansionOutcome.safeParse(JSON.parse(text)).data;
  } catch {
    return undefined;
  }
}

export async function readRecallToolUsage(
  db: Database.Database,
  ownerUserId: string | undefined,
  value: unknown,
  actor?: PluginActionContext,
): Promise<MemoryRecallToolUsageResult> {
  memoryRecallToolUsageRequest.parse(value);
  if (!ownerUserId || actor?.catId !== 'user' || actor.userId !== ownerUserId || actor.ownerAuthProvenance !== 'strict')
    throw new Error('recall_tool_usage_owner_required');
  await actor.assertCurrent();

  const recallEventStats = db.prepare<[number], MemoryRecallToolUsageResult['recallEventStats']>(
    "SELECT COUNT(*) AS total, COALESCE(SUM(consumed_json <> '[]'), 0) AS consumed, " +
    'COALESCE(SUM(reformulated), 0) AS reformulated, COALESCE(SUM(abandoned), 0) AS abandoned, ' +
    'COALESCE(SUM(fell_back_to_grep), 0) AS fellBackToGrep FROM recall_events WHERE timestamp >= ?',
  ).get(Date.now() - 86_400_000)!;
  const rows = db.prepare<[], string>(
    'SELECT expansion_funnel_json FROM recall_events WHERE expansion_funnel_json IS NOT NULL',
  ).pluck().all();
  let presentedEvents = 0;
  let followedEvents = 0;
  for (let offset = 0; offset < rows.length; offset += 256) {
    actor.signal?.throwIfAborted();
    for (const value of rows.slice(offset, offset + 256)) {
      const outcome = readOutcome(value);
      if (outcome === undefined) continue;
      presentedEvents++;
      if (outcome.followed > 0) followedEvents++;
    }
    if (offset + 256 < rows.length) await setImmediate(undefined, { signal: actor.signal });
  }
  await actor.assertCurrent();
  return { recallEventStats, expansionCounts: { presentedEvents, followedEvents } };
}
