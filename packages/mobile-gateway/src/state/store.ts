import { randomBytes } from 'node:crypto';
import { DAY_MS } from '../constants.js';
import { isFolded, listedStars, type HomeData } from '../model/home-data.js';
import { classifyMessage, catIdOf, mapMessage, type CatNames, type UpstreamMessage } from '../model/messages.js';
import type { Message } from '../model/protocol.js';
import { ACTIVITY_WINDOW_DAYS, type QuietGroup, type QuietThread, type QuietViewInput, type RunningExecution } from '../model/quiet-view.js';
import type { CatActivity } from '../model/status.js';

export interface UpstreamThread {
  readonly id: string;
  readonly title?: string | null;
  readonly parentThreadId?: string | null;
  readonly pinned?: boolean;
  readonly lastActiveAt?: number;
  readonly createdAt?: number;
  readonly participants?: readonly string[];
  readonly preferredCats?: readonly string[];
  readonly unreadCount?: number;
  /** Ids of the owner's labels on this thread; missing means none. */
  readonly labels?: readonly string[];
  /** How the thread shows tool output: the web's per-thread setting, also the phone's process view. Missing means `global`. */
  readonly bubbleCli?: 'global' | 'expanded' | 'collapsed';
  readonly deletedAt?: number | null;
  readonly systemKind?: unknown;
  readonly connectorHubState?: unknown;
}

export interface ThreadRecord {
  readonly id: string;
  readonly title: string | null;
  readonly parentId: string | null;
  readonly pinned: boolean;
  readonly lastActiveAt: number;
  readonly createdAt: number;
  readonly catHints: readonly string[];
  readonly labels: readonly string[];
  /** The host's `bubbleCli` (null when unset); `expanded` is the phone's `detail` process view. */
  readonly bubbleCli: string | null;
  unread: number;
}

export interface UpstreamCat {
  readonly id: string;
  readonly name?: string;
  readonly displayName?: string;
  readonly nickname?: string;
  readonly variantLabel?: string;
  readonly avatar?: string;
}

export interface CatInfo {
  readonly id: string;
  readonly name: string;
  readonly model: string | null;
  readonly avatar: string | null;
}

export interface UpstreamGroup {
  readonly id: string;
  readonly name?: string;
  readonly threadIds?: readonly string[];
}

export interface GroupRecord extends QuietGroup {
  readonly name: string | null;
}

export interface ExecutionRecord extends RunningExecution {
  readonly invocationId: string | null;
  readonly cancelable: boolean;
}

export interface UpstreamExecution {
  readonly executionId?: string;
  readonly turnInvocationId?: string;
  readonly threadId?: string;
  readonly catId?: string;
  readonly startedAt?: number;
  readonly cancelability?: { readonly state?: string };
}

/** Whether a thread belongs on any phone list at all. */
export function isListedThread(t: UpstreamThread): boolean {
  return !t.deletedAt && !t.systemKind && !t.connectorHubState && typeof t.id === 'string';
}

export function toThreadRecord(t: UpstreamThread, previous?: ThreadRecord): ThreadRecord {
  const hints = [...(t.preferredCats ?? []), ...(t.participants ?? [])].filter((v, i, a) => a.indexOf(v) === i);
  return {
    id: t.id,
    title: t.title ?? previous?.title ?? null,
    parentId: t.parentThreadId ?? previous?.parentId ?? null,
    pinned: t.pinned ?? previous?.pinned ?? false,
    lastActiveAt: t.lastActiveAt ?? previous?.lastActiveAt ?? 0,
    createdAt: t.createdAt ?? previous?.createdAt ?? 0,
    catHints: hints.length ? hints : (previous?.catHints ?? []),
    labels: Array.isArray(t.labels) ? t.labels.filter((id): id is string => typeof id === 'string') : [],
    bubbleCli: typeof t.bubbleCli === 'string' ? t.bubbleCli : null,
    unread: t.unreadCount ?? previous?.unread ?? 0,
  };
}

export function toCatInfo(c: UpstreamCat): CatInfo {
  return {
    id: c.id,
    name: c.nickname?.trim() || c.displayName?.trim() || c.name?.trim() || c.id,
    model: c.variantLabel?.trim() || null,
    avatar: c.avatar?.trim() || null,
  };
}

export function toExecutionRecord(e: UpstreamExecution): ExecutionRecord | null {
  if (!e.executionId || !e.threadId || !e.catId) return null;
  return {
    executionId: e.executionId,
    threadId: e.threadId,
    catId: e.catId,
    startedAt: e.startedAt ?? 0,
    invocationId: e.turnInvocationId ?? null,
    cancelable: e.cancelability?.state === 'cancelable',
  };
}

interface ThreadStats {
  owner: number[];
  ownerLastAt: number | null;
  cats: Map<string, number[]>;
  last: { kind: 'owner' | 'cat'; at: number; catId: string | null } | null;
}

const SEEN_PER_THREAD = 4000;

/** Everything the gateway knows; mutated only by the sync engine and the routes. */
export class GatewayStore {
  readonly threads = new Map<string, ThreadRecord>();
  readonly cats = new Map<string, CatInfo>();
  executions = new Map<string, ExecutionRecord>();
  groups: GroupRecord[] = [];
  /** The host's last good home data (stars and waiting items); null until it answered once. */
  homeData: HomeData | null = null;
  readonly activity = new Map<string, Map<string, CatActivity>>();
  /** Ids of every owner label named 「首页」 (kept by LabelKeeper); empty when there is none: nothing is pinned. */
  homeLabelIds: readonly string[] = [];
  /** Ids of every owner label named 「指挥」 (kept by LabelKeeper); empty when there is none: nothing leads. */
  leadLabelIds: readonly string[] = [];
  /**
   * Pins and unpins the host made whose labels read then failed: conversation → the answered state, so
   * every home built after the write shows it. `read` is the labels read count when it was set; LabelKeeper
   * drops it at the first labels read started after that which succeeds.
   */
  readonly pinOverrides = new Map<string, { readonly onHome: boolean; readonly read: number }>();
  readonly #stats = new Map<string, ThreadStats>();
  readonly #seen = new Map<string, Map<string, number>>();
  /** Counts thread upserts; a read that started at mark M does not overwrite a thread upserted after M. */
  #threadWrites = 0;
  readonly #upsertedAt = new Map<string, number>();
  /** This gateway start (a store lives for one start): a new run counts its versions from 1 again. */
  readonly run = randomBytes(8).toString('hex');
  #homeVersion = 0;

  constructor(private readonly now: () => number = Date.now) {}

  /** The next version of this run, for a home built or a write answered: one more each time, no clock. */
  nextHomeVersion(): number {
    return ++this.#homeVersion;
  }

  catNames: CatNames = (catId) => {
    const cat = this.cats.get(catId);
    return { name: cat?.name ?? catId, model: cat?.model ?? null };
  };

  #carriesAny(threadId: string, labelIds: readonly string[]): boolean {
    return this.threads.get(threadId)?.labels.some((id) => labelIds.includes(id)) ?? false;
  }

  /** The one place that decides whether a conversation is pinned to home: it carries a label named 「首页」. */
  isOnHome(threadId: string): boolean {
    return this.pinOverrides.get(threadId)?.onHome ?? this.#carriesAny(threadId, this.homeLabelIds);
  }

  /** The one place that decides whether a conversation is a lead conversation: it carries a label named 「指挥」. */
  isLead(threadId: string): boolean {
    return this.#carriesAny(threadId, this.leadLabelIds);
  }

  /** The home list itself: listed stars that are not folded, in host order (their final messages reach the phone). */
  homeRows(): string[] {
    return listedStars(this.homeData, this.threads)
      .filter((s) => !isFolded(s.rank, this.isOnHome(s.threadId)))
      .map((s) => s.threadId);
  }

  /** Take before an upstream thread read and pass to setThreads / upsertThread. */
  threadsMark(): number {
    return this.#threadWrites;
  }

  /**
   * Replace the list with a full read that started at `readMark`. A thread upserted after that keeps
   * its newer copy: the slow full list must not undo a label the owner just switched from the phone.
   */
  setThreads(list: readonly UpstreamThread[], readMark = this.#threadWrites): void {
    const newer = (id: string) => (this.#upsertedAt.get(id) ?? 0) > readMark;
    const keep = new Set<string>();
    for (const t of list) {
      if (!isListedThread(t)) continue;
      keep.add(t.id);
      if (!newer(t.id)) this.threads.set(t.id, toThreadRecord(t, this.threads.get(t.id)));
    }
    for (const id of [...this.threads.keys()]) if (!keep.has(id) && !newer(id)) this.threads.delete(id);
    for (const [id, at] of this.#upsertedAt) if (at <= readMark) this.#upsertedAt.delete(id);
  }

  /** Take in one thread; with `readMark`, skipped when the thread was upserted again after that read started. */
  upsertThread(t: UpstreamThread, readMark?: number): void {
    if (readMark !== undefined && (this.#upsertedAt.get(t.id) ?? 0) > readMark) return;
    this.#upsertedAt.set(t.id, ++this.#threadWrites);
    if (!isListedThread(t)) {
      this.threads.delete(t.id);
      return;
    }
    this.threads.set(t.id, toThreadRecord(t, this.threads.get(t.id)));
  }

  setGroups(list: readonly UpstreamGroup[]): void {
    this.groups = list
      .filter((g) => typeof g.id === 'string' && Array.isArray(g.threadIds))
      .map((g) => ({ id: g.id, name: g.name?.trim() || null, threadIds: [...(g.threadIds ?? [])] }));
  }

  setExecutions(list: readonly UpstreamExecution[]): void {
    const next = new Map<string, ExecutionRecord>();
    for (const e of list) {
      const record = toExecutionRecord(e);
      if (record) next.set(record.executionId, record);
    }
    this.executions = next;
  }

  /** Message cursor (`timestamp:id`) for paging older history from a message id we returned. */
  cursorOf(threadId: string, messageId: string): string | null {
    const at = this.#seen.get(threadId)?.get(messageId);
    return at === undefined ? null : `${at}:${messageId}`;
  }

  #statsOf(threadId: string): ThreadStats {
    let s = this.#stats.get(threadId);
    if (!s) {
      s = { owner: [], ownerLastAt: null, cats: new Map(), last: null };
      this.#stats.set(threadId, s);
    }
    return s;
  }

  /**
   * Take in upstream messages of one thread (any order, duplicates allowed). Returns the messages that
   * became final for the first time, mapped and in timeline order. Processing drafts are not counted
   * until they settle, so a reply that is still streaming is announced once, when it is done.
   */
  ingest(threadId: string, messages: readonly UpstreamMessage[]): Message[] {
    let seen = this.#seen.get(threadId);
    if (!seen) {
      seen = new Map();
      this.#seen.set(threadId, seen);
    }
    const fresh: Message[] = [];
    const sorted = [...messages].sort((a, b) => (a.timelineOrderAt ?? a.timestamp) - (b.timelineOrderAt ?? b.timestamp));
    for (const m of sorted) {
      if (!m || typeof m.id !== 'string') continue;
      const processing = m.lifecycle?.status === 'processing' || (m as { isDraft?: boolean }).isDraft === true;
      if (seen.has(m.id) || processing) continue;
      seen.set(m.id, m.timelineOrderAt ?? m.timestamp);
      const cls = classifyMessage(m);
      const stats = this.#statsOf(threadId);
      if (cls === 'owner') {
        stats.owner.push(m.timestamp);
        stats.ownerLastAt = Math.max(stats.ownerLastAt ?? 0, m.timestamp);
        if (!stats.last || m.timestamp >= stats.last.at) stats.last = { kind: 'owner', at: m.timestamp, catId: null };
      } else if (cls === 'cat') {
        const catId = catIdOf(m);
        if (catId) {
          const list = stats.cats.get(catId) ?? [];
          list.push(m.timestamp);
          stats.cats.set(catId, list);
        }
        if (!stats.last || m.timestamp >= stats.last.at) stats.last = { kind: 'cat', at: m.timestamp, catId };
      }
      const mapped = mapMessage(m, threadId, this.catNames);
      if (mapped) fresh.push(mapped);
    }
    if (seen.size > SEEN_PER_THREAD) {
      const drop = [...seen.entries()].sort((a, b) => a[1] - b[1]).slice(0, seen.size - SEEN_PER_THREAD);
      for (const [id] of drop) seen.delete(id);
    }
    return fresh;
  }

  /** Record a message the owner just sent through the gateway (before the upstream echo). */
  noteOwnerSent(threadId: string, messageId: string, at: number): void {
    this.ingest(threadId, [{ id: messageId, from: { kind: 'user' }, type: 'user', timestamp: at, content: ' ' }]);
    const thread = this.threads.get(threadId);
    if (thread) thread.unread = 0;
  }

  lastOf(threadId: string): ThreadStats['last'] {
    return this.#stats.get(threadId)?.last ?? null;
  }

  ownerLastAt(threadId: string): number | null {
    return this.#stats.get(threadId)?.ownerLastAt ?? null;
  }

  /** Messages per cat in this thread within the activity window. */
  catCountsFor(threadId: string): Map<string, number> {
    const windowStart = this.now() - ACTIVITY_WINDOW_DAYS * DAY_MS;
    const counts = new Map<string, number>();
    for (const [catId, times] of this.#stats.get(threadId)?.cats ?? []) {
      const n = times.filter((t) => t >= windowStart).length;
      if (n) counts.set(catId, n);
    }
    return counts;
  }

  quietInput(): QuietViewInput {
    const now = this.now();
    const windowStart = now - ACTIVITY_WINDOW_DAYS * DAY_MS;
    const threads: QuietThread[] = [...this.threads.values()];
    const ownerActivity = new Map<string, { count: number; lastAt: number | null }>();
    const catCounts = new Map<string, Map<string, number>>();
    for (const [threadId, s] of this.#stats) {
      s.owner = s.owner.filter((t) => t >= windowStart);
      ownerActivity.set(threadId, { count: s.owner.length, lastAt: s.ownerLastAt });
      const counts = new Map<string, number>();
      for (const [catId, times] of s.cats) {
        const kept = times.filter((t) => t >= windowStart);
        if (kept.length) s.cats.set(catId, kept);
        else s.cats.delete(catId);
        if (kept.length) counts.set(catId, kept.length);
      }
      catCounts.set(threadId, counts);
    }
    const pinned = new Set([...this.threads.values()].filter((t) => t.pinned).map((t) => t.id));
    return {
      now,
      threads,
      ownerActivity,
      catCounts,
      pinned,
      groups: this.groups,
      running: [...this.executions.values()],
    };
  }

  activityOf(threadId: string): Map<string, CatActivity> {
    let map = this.activity.get(threadId);
    if (!map) {
      map = new Map();
      this.activity.set(threadId, map);
    }
    return map;
  }
}
