import { DAY_MS } from '../constants.js';
import { isFolded, listedStars, type HomeData } from '../model/home-data.js';
import { classifyMessage, catIdOf, isDraft, mapMessage, type CatNames, type UpstreamMessage } from '../model/messages.js';
import type { Message } from '../model/protocol.js';
import { ACTIVITY_WINDOW_DAYS, type QuietThread, type QuietViewInput } from '../model/quiet-view.js';
import type { CatActivity } from '../model/status.js';
import type { MessagePage } from '../upstream/reads.js';
import { PinStates } from './pin-states.js';
import {
  isListedThread,
  toExecutionRecord,
  toThreadRecord,
  type CatInfo,
  type ExecutionRecord,
  type GroupRecord,
  type ThreadRecord,
  type UpstreamExecution,
  type UpstreamGroup,
  type UpstreamThread,
} from './records.js';

export * from './records.js';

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
  #homeData: HomeData | null = null;
  /** How far back each thread's history was read: the next older page, or null once it reached the start. */
  readonly #reach = new Map<string, { cursor: string; at: number } | null>();
  readonly activity = new Map<string, Map<string, CatActivity>>();
  /** Ids of every owner label named 「首页」 (set by LabelKeeper); empty when there is none: nothing is pinned. */
  homeLabelIds: readonly string[] = [];
  /** Ids of every owner label named 「指挥」 (set by LabelKeeper); empty when there is none: nothing leads. */
  leadLabelIds: readonly string[] = [];
  readonly #listeners: Array<() => void> = [];
  /** Pins and unpins the host accepted, standing until the store knows the conversation after them (pin-states.ts). */
  readonly pinOverrides = new PinStates(() => this.#notify());
  readonly #stats = new Map<string, ThreadStats>();
  readonly #seen = new Map<string, Map<string, number>>();
  /** Counts thread writes (anything taken in for a thread); per thread, the count when it was last written. */
  #threadWrites = 0;
  readonly #upsertedAt = new Map<string, number>();
  #homeVersion = 0;

  /** `run`: this gateway start (see run-counter.ts; a store lives for one start). Its versions count from 1. */
  constructor(
    private readonly now: () => number = Date.now,
    readonly run: number = 1,
  ) {}

  /** The host's last good home data (stars and waiting items); null until it answered once. */
  get homeData(): HomeData | null {
    return this.#homeData;
  }

  /** The owner times on its stars are kept for their threads: a star that later leaves the list stays known. */
  set homeData(data: HomeData | null) {
    this.#homeData = data;
    for (const star of data?.stars ?? []) if (star.ownerLastAt !== null) this.#noteOwnerAt(star.threadId, star.ownerLastAt);
  }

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

  /** Threads, label ids or pin states changed: what home shows may have changed. */
  listen(listener: () => void): void {
    this.#listeners.push(listener);
  }

  #notify(): void {
    for (const listener of this.#listeners) listener();
  }

  /** Settle the ids of one of the two labels from a labels read; tells the listeners when they changed. */
  setLabelIds(field: 'homeLabelIds' | 'leadLabelIds', ids: readonly string[]): void {
    const now = this[field];
    if (now.length === ids.length && now.every((id, i) => id === ids[i])) return;
    this[field] = ids;
    this.#notify();
  }

  /** Take when a thread read (or a thread write) is sent, and pass with what it brings (see thread-reads.ts). */
  threadsMark(): number {
    return this.#threadWrites;
  }

  /** A mark later than every thread read sent so far: a read sent from now on is at or after it. */
  threadsMarkAfterNow(): number {
    return ++this.#threadWrites;
  }

  #newer(id: string, readMark: number): boolean {
    return (this.#upsertedAt.get(id) ?? 0) > readMark;
  }

  #written(id: string): void {
    this.#upsertedAt.set(id, ++this.#threadWrites);
  }

  /**
   * Take in the full list, read at `readMark`. A thread written after that (a write's answer, a newer read)
   * is left as it is and returned: the list may be older for it, so the caller reads it again; so is one
   * the list lacks. Every thread applied counts as a write, so an older single read is not applied over it.
   */
  setThreads(list: readonly UpstreamThread[], readMark = this.#threadWrites): string[] {
    const listed = new Set<string>();
    const again: string[] = [];
    for (const t of list) {
      if (!isListedThread(t)) continue;
      listed.add(t.id);
      if (this.#newer(t.id, readMark)) {
        again.push(t.id);
        continue;
      }
      this.threads.set(t.id, toThreadRecord(t, this.threads.get(t.id)));
      this.#written(t.id);
      this.pinOverrides.threadTaken(t.id, readMark);
    }
    for (const id of [...this.threads.keys()]) {
      if (listed.has(id)) continue;
      if (this.#newer(id, readMark)) again.push(id);
      else this.forgetThread(id, readMark);
    }
    this.#notify();
    return again;
  }

  /**
   * Take in one thread from the host. With `readMark` (taken when its read or write was sent), it is not
   * applied when a write for that thread landed meanwhile: false, read it again. A thread that is not
   * listed (deleted, system) leaves the store.
   */
  upsertThread(t: UpstreamThread, readMark?: number): boolean {
    if (readMark !== undefined && this.#newer(t.id, readMark)) return false;
    this.#written(t.id);
    if (!isListedThread(t)) this.threads.delete(t.id);
    else this.threads.set(t.id, toThreadRecord(t, this.threads.get(t.id)));
    this.pinOverrides.threadTaken(t.id, readMark);
    this.#notify();
    return true;
  }

  /** The host does not have this thread (a read sent at `readMark`): forgotten, unless a write landed since. */
  forgetThread(id: string, readMark: number): boolean {
    if (this.#newer(id, readMark)) return false;
    this.#written(id);
    this.threads.delete(id);
    this.pinOverrides.drop(id);
    this.#notify();
    return true;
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
      if (seen.has(m.id) || isDraft(m)) continue;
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

  /**
   * When the owner last spoke in `threadId`, as far as the gateway knows: the newest of his messages it read
   * or saw arrive, the host's `ownerLastAt` on any star it was given (kept when the star leaves the list),
   * and what a look further back found (`reachedBack`).
   */
  ownerLastAt(threadId: string): number | null {
    return this.#stats.get(threadId)?.ownerLastAt ?? null;
  }

  /** The owner spoke in `threadId` at `at` (from the host or an older page): kept if later than what is known. */
  #noteOwnerAt(threadId: string, at: number): void {
    const stats = this.#statsOf(threadId);
    stats.ownerLastAt = Math.max(stats.ownerLastAt ?? at, at);
  }

  /**
   * A page of `threadId`'s history the gateway read (its latest at start, or an older one looking for the
   * owner's last word): where the next older page starts, unless it reached the beginning. Owner messages on
   * an older page count as his last word there; the page is not taken in as messages (nothing on it is new).
   */
  reachedBack(threadId: string, page: MessagePage, older = false): void {
    if (older) for (const m of page.messages) if (classifyMessage(m) === 'owner') this.#noteOwnerAt(threadId, m.timestamp);
    const known = this.#reach.get(threadId);
    if (known === null) return;
    const oldest = Math.min(...page.messages.map((m) => m.timestamp));
    if (!page.hasMore || !page.historyPageCursor || !Number.isFinite(oldest)) this.#reach.set(threadId, null);
    else if (!known || oldest < known.at) this.#reach.set(threadId, { cursor: page.historyPageCursor, at: oldest });
  }

  /**
   * Listed threads where the owner's last word is not known and lies before what was read: the cursor of the
   * next older page and the time of the oldest message read (his last word there is older than that).
   */
  ownerUnknownBack(): Array<{ threadId: string; cursor: string; at: number }> {
    const out: Array<{ threadId: string; cursor: string; at: number }> = [];
    for (const [threadId, reach] of this.#reach) {
      if (reach && this.threads.has(threadId) && this.ownerLastAt(threadId) === null) out.push({ threadId, ...reach });
    }
    return out;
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
