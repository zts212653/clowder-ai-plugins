/**
 * The quiet view: which conversations and groups the phone home shows, in what order, and who
 * leads each one. This is the only place these rules live (protocol v1, "Home"). The rules are
 * expected to change after the owner tries the prototype, so this module is a pure function of
 * plain data with no transport, clock or I/O of its own.
 */

import { DAY_MS } from '../constants.js';
import { isLeadTitle } from './lead-title.js';

/** How many slots the home shows. */
export const QUIET_VIEW_SLOTS = 5;
/** A slot retires when the owner has been silent in it this long and nothing under it runs. */
export const RETIRE_AFTER_DAYS = 7;
/** Window for "how much did the owner / each cat say here". */
export const ACTIVITY_WINDOW_DAYS = 10;

export interface QuietThread {
  readonly id: string;
  /** Lead conversations are told apart by their title (see lead.ts). */
  readonly title: string | null;
  readonly parentId: string | null;
  readonly lastActiveAt: number;
  /** Ordered preference when message counts tie or are absent (preferred cats, then participants). */
  readonly catHints: readonly string[];
}

export interface OwnerActivity {
  /** Owner messages in this thread within ACTIVITY_WINDOW_DAYS. */
  readonly count: number;
  /** Time of the owner's last message here; null when unknown or never. */
  readonly lastAt: number | null;
}

export interface QuietGroup {
  readonly id: string;
  readonly threadIds: readonly string[];
}

export interface RunningExecution {
  readonly threadId: string;
  readonly executionId: string;
  readonly catId: string;
  readonly startedAt: number;
}

export interface QuietViewInput {
  readonly now: number;
  readonly threads: readonly QuietThread[];
  readonly ownerActivity: ReadonlyMap<string, OwnerActivity>;
  /** Per thread, per cat: messages within ACTIVITY_WINDOW_DAYS. */
  readonly catCounts: ReadonlyMap<string, ReadonlyMap<string, number>>;
  readonly pinned: ReadonlySet<string>;
  readonly groups: readonly QuietGroup[];
  readonly running: readonly RunningExecution[];
}

export interface ConversationSlotView {
  readonly kind: 'conversation';
  readonly threadId: string;
  readonly lastHumanAt: number | null;
  readonly pinned: boolean;
  readonly leadCatId: string | null;
  /** Running threads opened from this one, all the way down (not counting itself). */
  readonly runningUnder: readonly string[];
}

export interface GroupSlotView {
  readonly kind: 'group';
  readonly groupId: string;
  readonly memberIds: readonly string[];
  /** The member the owner spoke in last. */
  readonly latestId: string;
  readonly lastHumanAt: number | null;
  readonly pinned: boolean;
  /** Running members plus running threads opened from any member. */
  readonly runningUnder: readonly string[];
}

export type SlotView = ConversationSlotView | GroupSlotView;

export interface WorkingView {
  readonly threadId: string;
  /** Thread it was opened from; for a group member with no parent, the group's id. */
  readonly parentId: string | null;
  readonly groupId: string | null;
  readonly leadCatId: string | null;
  readonly startedAt: number;
}

export interface LineView {
  readonly threadId: string;
  readonly lastHumanAt: number | null;
  readonly pinned: boolean;
  readonly runningUnder: readonly string[];
}

export interface QuietView {
  /** Corner list: up to five slots the owner is talking in. */
  readonly talking: readonly SlotView[];
  readonly working: readonly WorkingView[];
  /** Home: active lead conversations (owner spoke within RETIRE_AFTER_DAYS, or something under it runs). */
  readonly lines: readonly LineView[];
  /** Home, folded: every other lead conversation, same order. */
  readonly olderLines: readonly LineView[];
  /** The lead conversation the owner spoke in last; the home composer sends there. */
  readonly composeTarget: string | null;
  /** Candidate slots that left the view because they went cold (for diagnostics and tests). */
  readonly retired: readonly string[];
}

export interface ThreadIndex {
  readonly byId: ReadonlyMap<string, QuietThread>;
  readonly children: ReadonlyMap<string, readonly string[]>;
}

export function indexThreads(threads: readonly QuietThread[]): ThreadIndex {
  const byId = new Map(threads.map((t) => [t.id, t] as const));
  const children = new Map<string, string[]>();
  for (const thread of threads) {
    if (!thread.parentId || !byId.has(thread.parentId)) continue;
    const list = children.get(thread.parentId) ?? [];
    list.push(thread.id);
    children.set(thread.parentId, list);
  }
  return { byId, children };
}

/** Every thread opened from `threadId`, following parentThreadId all the way down. */
export function descendantsOf(index: ThreadIndex, threadId: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>([threadId]);
  const stack = [...(index.children.get(threadId) ?? [])];
  while (stack.length) {
    const id = stack.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    stack.push(...(index.children.get(id) ?? []));
  }
  return out;
}

/** The cat with the most messages here in the window; ties and silence fall back to the hints. */
export function leadingCat(
  thread: QuietThread | undefined,
  counts: ReadonlyMap<string, number> | undefined,
): string | null {
  const hints = thread?.catHints ?? [];
  const rank = (catId: string) => {
    const i = hints.indexOf(catId);
    return i === -1 ? Number.MAX_SAFE_INTEGER : i;
  };
  let best: string | null = null;
  let bestCount = 0;
  for (const [catId, count] of counts ?? []) {
    if (count <= 0) continue;
    if (
      best === null ||
      count > bestCount ||
      (count === bestCount && (rank(catId) < rank(best) || (rank(catId) === rank(best) && catId < best)))
    ) {
      best = catId;
      bestCount = count;
    }
  }
  return best ?? hints[0] ?? null;
}

function newerFirst(a: number | null, b: number | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return b - a;
}

interface Candidate {
  readonly slot: SlotView;
  readonly ownerCount: number;
  readonly lastActiveAt: number;
  readonly key: string;
}

export function buildQuietView(input: QuietViewInput): QuietView {
  const index = indexThreads(input.threads);
  const runningByThread = new Map<string, RunningExecution[]>();
  for (const run of input.running) {
    if (!index.byId.has(run.threadId)) continue;
    const list = runningByThread.get(run.threadId) ?? [];
    list.push(run);
    runningByThread.set(run.threadId, list);
  }
  const isRunning = (id: string) => runningByThread.has(id);
  const activity = (id: string): OwnerActivity => input.ownerActivity.get(id) ?? { count: 0, lastAt: null };
  const lead = (id: string) => leadingCat(index.byId.get(id), input.catCounts.get(id));
  const runningUnder = (ids: readonly string[], includeSelf: boolean) => {
    const out = new Set<string>();
    for (const id of ids) {
      if (includeSelf && isRunning(id)) out.add(id);
      for (const d of descendantsOf(index, id)) if (isRunning(d)) out.add(d);
    }
    return [...out];
  };
  const retireBefore = input.now - RETIRE_AFTER_DAYS * DAY_MS;
  const warm = (lastAt: number | null) => lastAt !== null && lastAt >= retireBefore;

  const groupOf = new Map<string, QuietGroup>();
  for (const group of input.groups) {
    const members = group.threadIds.filter((id) => index.byId.has(id));
    if (members.length < 2) continue;
    const kept = { id: group.id, threadIds: members };
    for (const id of members) if (!groupOf.has(id)) groupOf.set(id, kept);
  }

  const candidates: Candidate[] = [];
  const retired: string[] = [];
  const seenGroups = new Set<string>();
  for (const thread of input.threads) {
    const group = groupOf.get(thread.id);
    if (group) {
      if (seenGroups.has(group.id)) continue;
      seenGroups.add(group.id);
      const members = group.threadIds.filter((id) => groupOf.get(id) === group);
      const latestId = [...members].sort(
        (a, b) =>
          newerFirst(activity(a).lastAt, activity(b).lastAt) ||
          (index.byId.get(b)?.lastActiveAt ?? 0) - (index.byId.get(a)?.lastActiveAt ?? 0) ||
          a.localeCompare(b),
      )[0]!;
      const lastHumanAt = activity(latestId).lastAt;
      const pinned = members.some((id) => input.pinned.has(id));
      const under = runningUnder(members, true);
      if (!pinned && lastHumanAt === null) continue; // the owner has not talked here
      const slot: GroupSlotView = { kind: 'group', groupId: group.id, memberIds: members, latestId, lastHumanAt, pinned, runningUnder: under };
      if (!pinned && !warm(lastHumanAt) && under.length === 0) {
        retired.push(`group:${group.id}`);
        continue;
      }
      candidates.push({
        slot,
        ownerCount: members.reduce((sum, id) => sum + activity(id).count, 0),
        lastActiveAt: Math.max(...members.map((id) => index.byId.get(id)?.lastActiveAt ?? 0)),
        key: `group:${group.id}`,
      });
      continue;
    }
    const own = activity(thread.id);
    const pinned = input.pinned.has(thread.id);
    if (!pinned && own.lastAt === null) continue;
    const under = runningUnder([thread.id], false);
    if (!pinned && !warm(own.lastAt) && under.length === 0) {
      retired.push(thread.id);
      continue;
    }
    candidates.push({
      slot: { kind: 'conversation', threadId: thread.id, lastHumanAt: own.lastAt, pinned, leadCatId: lead(thread.id), runningUnder: under },
      ownerCount: own.count,
      lastActiveAt: thread.lastActiveAt,
      key: thread.id,
    });
  }

  candidates.sort(
    (a, b) =>
      newerFirst(a.slot.lastHumanAt, b.slot.lastHumanAt) ||
      b.ownerCount - a.ownerCount ||
      b.lastActiveAt - a.lastActiveAt ||
      a.key.localeCompare(b.key),
  );
  const talking = candidates.slice(0, QUIET_VIEW_SLOTS).map((c) => c.slot);

  const working: WorkingView[] = [];
  const listed = new Set<string>();
  for (const slot of talking) {
    const groupId = slot.kind === 'group' ? slot.groupId : null;
    for (const threadId of slot.runningUnder) {
      if (listed.has(threadId)) continue;
      listed.add(threadId);
      const runs = runningByThread.get(threadId) ?? [];
      working.push({
        threadId,
        parentId: index.byId.get(threadId)?.parentId ?? (groupId ? `group:${groupId}` : null),
        groupId,
        leadCatId: lead(threadId),
        startedAt: Math.min(...runs.map((r) => r.startedAt)),
      });
    }
  }
  working.sort((a, b) => b.startedAt - a.startedAt || a.threadId.localeCompare(b.threadId));

  // Lead conversations: every one is on home; the active ones in `lines`, the rest folded.
  const lines: LineView[] = [];
  const olderLines: LineView[] = [];
  for (const thread of input.threads) {
    if (!isLeadTitle(thread.title)) continue;
    const line: LineView = {
      threadId: thread.id,
      lastHumanAt: activity(thread.id).lastAt,
      pinned: input.pinned.has(thread.id),
      runningUnder: runningUnder([thread.id], false),
    };
    (warm(line.lastHumanAt) || line.runningUnder.length > 0 ? lines : olderLines).push(line);
  }
  const lineOrder = (a: LineView, b: LineView) =>
    newerFirst(a.lastHumanAt, b.lastHumanAt) ||
    Number(b.pinned) - Number(a.pinned) ||
    (index.byId.get(b.threadId)?.lastActiveAt ?? 0) - (index.byId.get(a.threadId)?.lastActiveAt ?? 0) ||
    a.threadId.localeCompare(b.threadId);
  lines.sort(lineOrder);
  olderLines.sort(lineOrder);

  // The newest owner message wins, so the first spoken-in line of either list is the target.
  const spoken = [...lines, ...olderLines].filter((l) => l.lastHumanAt !== null).sort(lineOrder);
  const composeTarget = spoken[0]?.threadId ?? null;

  return { talking, working, lines, olderLines, composeTarget, retired };
}

/** Number of running threads opened from `threadId` (threads, not cats). */
export function runningUnderCount(input: Pick<QuietViewInput, 'threads' | 'running'>, threadId: string, index = indexThreads(input.threads)): number {
  const running = new Set(input.running.map((r) => r.threadId));
  return descendantsOf(index, threadId).filter((id) => running.has(id)).length;
}
