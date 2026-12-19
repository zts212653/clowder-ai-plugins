import { DAY_MS } from '../constants.js';
import { foldedOf, listedStars, type HomeData } from '../model/home-data.js';
import { classifyMessage, catIdOf, isDraft, mapMessage, type CatNames, type UpstreamMessage } from '../model/messages.js';
import { isTerminalProposal, toCardResolution, type ProposalResolutionLookup, type UpstreamProposal } from '../model/proposals.js';
import type { Message } from '../model/protocol.js';
import { ACTIVITY_WINDOW_DAYS, type QuietThread, type QuietViewInput } from '../model/quiet-view.js';
import type { CatActivity } from '../model/status.js';
import { PinStates } from './pin-states.js';
import {
  isListedThread,
  toCatInfo,
  toExecutionRecord,
  toThreadRecord,
  type CatInfo,
  type ExecutionRecord,
  type GroupRecord,
  type ThreadRecord,
  type UpstreamCat,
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
const RAW_CONTENT_PER_THREAD = 200;
/** Owner sends with pictures whose host form is still to come (a canceled one never comes): the oldest are forgotten. */
const AWAITING_PICTURES_MAX = 200;
const PROPOSALS_CACHE_MAX = 1000;

/** Everything the gateway knows; mutated only by the sync engine and the routes. */
export class GatewayStore {
  readonly threads = new Map<string, ThreadRecord>();
  readonly cats = new Map<string, CatInfo>();
  executions = new Map<string, ExecutionRecord>();
  groups: GroupRecord[] = [];
  #homeData: HomeData | null = null;
  readonly activity = new Map<string, Map<string, CatActivity>>();
  /** Ids of every owner label named 「首页」 (set by LabelKeeper); empty when there is none: nothing is pinned. */
  homeLabelIds: readonly string[] = [];
  /** Ids of every owner label named 「指挥」 (set by LabelKeeper); empty when there is none: nothing leads. */
  leadLabelIds: readonly string[] = [];
  /** Ids of every owner label named 「总」 (set by LabelKeeper); empty when there is none. */
  generalLabelIds: readonly string[] = [];
  readonly #listeners: Array<() => void> = [];
  /** Pins and unpins the host accepted, standing until the store knows the conversation after them (pin-states.ts). */
  readonly pinOverrides = new PinStates(() => this.#notify());
  /** 「总」 label writes the host accepted, standing until labels and thread reads catch up. */
  readonly generalOverrides = new PinStates(() => this.#notify());
  readonly #stats = new Map<string, ThreadStats>();
  readonly #seen = new Map<string, Map<string, { at: number; seq: number }>>();
  readonly #rawContent = new Map<string, Map<string, string>>();
  readonly #lastCat = new Map<string, { at: number; seq: number }>();
  readonly #proposals = new Map<string, UpstreamProposal>();
  #seenSeq = 0;
  /** Owner sends with pictures, not echoed (`threadId\nmessageId`), oldest first: their host form is still to come. */
  readonly #awaitingPictures = new Set<string>();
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
    this.noteOwnerTimes(data?.stars ?? []);
  }

  /** The host's `ownerLastAt` on these stars (from any read of its home data): kept where later than what is known. */
  noteOwnerTimes(stars: ReadonlyArray<{ readonly threadId: string; readonly ownerLastAt: number | null }>): void {
    for (const star of stars) {
      if (star.ownerLastAt === null) continue;
      const stats = this.#statsOf(star.threadId);
      stats.ownerLastAt = Math.max(stats.ownerLastAt ?? star.ownerLastAt, star.ownerLastAt);
    }
  }

  /** The next version of this run, for a home built or a write answered: one more each time, no clock. */
  nextHomeVersion(): number {
    return ++this.#homeVersion;
  }

  catNames: CatNames = (catId) => {
    const cat = this.cats.get(catId);
    return { name: cat?.name ?? catId, model: cat?.model ?? null };
  };

  getProposal(proposalId: string): UpstreamProposal | undefined {
    return this.#proposals.get(proposalId);
  }

  /** Invalidates only the exact non-terminal snapshot a failed re-read started from, preserving any newer update. */
  forgetUnverifiedProposal(previous: UpstreamProposal): void {
    if (!isTerminalProposal(previous) && this.#proposals.get(previous.proposalId) === previous) {
      this.#proposals.delete(previous.proposalId);
    }
  }

  setProposal(proposal: UpstreamProposal): void {
    const existing = this.#proposals.get(proposal.proposalId);
    if (existing && isTerminalProposal(existing) && !isTerminalProposal(proposal)) {
      return;
    }
    this.#proposals.delete(proposal.proposalId);
    this.#proposals.set(proposal.proposalId, proposal);
    if (this.#proposals.size > PROPOSALS_CACHE_MAX) {
      this.#proposals.delete(this.#proposals.keys().next().value!);
    }
  }

  resolveProposal: ProposalResolutionLookup = (proposalId) => {
    const proposal = this.#proposals.get(proposalId);
    if (!proposal) return { status: 'unknown' };
    return toCardResolution(proposal, (id) => this.threads.get(id)?.title?.trim() || undefined) ?? undefined;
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

  /** Whether a conversation carries the 「总」 label (or a freshly accepted write setting it). */
  isGeneral(threadId: string): boolean {
    return this.generalOverrides.get(threadId)?.onHome ?? this.#carriesAny(threadId, this.generalLabelIds);
  }

  /** The conversation carrying 「总」 (most recently active if more than one), or null when none is tagged. */
  generalThreadId(): string | null {
    let best: ThreadRecord | null = null;
    for (const thread of this.threads.values()) {
      if (!this.isGeneral(thread.id)) continue;
      if (!best || thread.lastActiveAt > best.lastActiveAt || (thread.lastActiveAt === best.lastActiveAt && thread.id < best.id)) {
        best = thread;
      }
    }
    return best?.id ?? null;
  }

  /** Replace the cat catalog sorted by the owner's `catOrder` (matching desktop `sortCatsByOrder`). */
  setCats(cats: readonly UpstreamCat[], catOrder: readonly string[] = []): void {
    const valid = cats.filter((c) => typeof c?.id === 'string');
    const byId = new Map(valid.map((c) => [c.id, c]));
    const ordered: UpstreamCat[] = [];
    const placed = new Set<string>();
    for (const id of catOrder) {
      if (placed.has(id)) continue;
      const found = byId.get(id);
      if (found) {
        ordered.push(found);
        placed.add(id);
      }
    }
    for (const cat of valid) {
      if (!placed.has(cat.id)) ordered.push(cat);
    }
    this.cats.clear();
    for (const cat of ordered) this.cats.set(cat.id, toCatInfo(cat));
  }

  /** Raw upstream markdown content of a message when still in memory (for unique quote offset matching). */
  rawMessageContent(threadId: string, messageId: string): string | null {
    return this.#rawContent.get(threadId)?.get(messageId) ?? null;
  }

  /** Cats that have spoken in `threadId`, most recent speaker first, followed by thread participant hints. */
  inThreadCatIds(threadId: string): string[] {
    const stats = this.#stats.get(threadId);
    const ranked: Array<{ id: string; lastAt: number }> = [];
    for (const [catId, times] of stats?.cats ?? []) {
      const lastAt = times.length ? Math.max(...times) : 0;
      ranked.push({ id: catId, lastAt });
    }
    ranked.sort((a, b) => b.lastAt - a.lastAt || a.id.localeCompare(b.id));
    const ordered = ranked.map((r) => r.id);
    const seen = new Set(ordered);
    for (const hint of this.threads.get(threadId)?.catHints ?? []) {
      if (!seen.has(hint)) {
        seen.add(hint);
        ordered.push(hint);
      }
    }
    return ordered;
  }

  /** The home list itself: listed stars that are not folded, in host order (their final messages reach the phone). */
  homeRows(): string[] {
    return listedStars(this.homeData, this.threads)
      .filter((s) => !foldedOf(s, this.isOnHome(s.threadId)))
      .map((s) => s.threadId);
  }

  /** Threads, label ids or pin states changed: what home shows may have changed. */
  listen(listener: () => void): void {
    this.#listeners.push(listener);
  }

  #notify(): void {
    for (const listener of this.#listeners) listener();
  }

  /** Settle the ids of one of the labels from a labels read; tells the listeners when they changed. */
  setLabelIds(field: 'homeLabelIds' | 'leadLabelIds' | 'generalLabelIds', ids: readonly string[]): void {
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
      this.generalOverrides.threadTaken(t.id, readMark);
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
    this.generalOverrides.threadTaken(t.id, readMark);
    this.#notify();
    return true;
  }

  /** The host does not have this thread (a read sent at `readMark`): forgotten, unless a write landed since. */
  forgetThread(id: string, readMark: number): boolean {
    if (this.#newer(id, readMark)) return false;
    this.#written(id);
    this.threads.delete(id);
    this.#lastCat.delete(id);
    this.#rawContent.delete(id);
    this.pinOverrides.drop(id);
    this.generalOverrides.drop(id);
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
    const entry = this.#seen.get(threadId)?.get(messageId);
    return entry === undefined ? null : `${entry.at}:${messageId}`;
  }

  /** True when `a` is known to be at or before `b` in this thread's timeline order (conservative: false when unknown). */
  messageAtOrBefore(threadId: string, a: string, b: string): boolean {
    if (a === b) return true;
    const seen = this.#seen.get(threadId);
    const pa = seen?.get(a);
    const pb = seen?.get(b);
    if (!pa || !pb) return false;
    return pa.at < pb.at || (pa.at === pb.at && pa.seq <= pb.seq);
  }

  /** True when `messageId` is known and no cat message known to the gateway comes after it in this thread. */
  noNewerCatMessage(threadId: string, messageId: string): boolean {
    const pm = this.#seen.get(threadId)?.get(messageId);
    if (!pm) return false;
    const lastCat = this.#lastCat.get(threadId);
    if (!lastCat) return true;
    return lastCat.at < pm.at || (lastCat.at === pm.at && lastCat.seq <= pm.seq);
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
   * until they settle, so a reply that is still streaming is announced once, when it is done. An owner message
   * the gateway echoed without its pictures comes again once, when its host form is read (not counted again).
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
      if (!m || typeof m.id !== 'string' || isDraft(m)) continue;
      if (typeof m.content === 'string' && m.content.trim()) {
        let rawMap = this.#rawContent.get(threadId);
        if (!rawMap) {
          rawMap = new Map();
          this.#rawContent.set(threadId, rawMap);
        }
        rawMap.set(m.id, m.content);
        if (rawMap.size > RAW_CONTENT_PER_THREAD) rawMap.delete(rawMap.keys().next().value!);
      }
      if (seen.has(m.id)) {
        if (this.#awaitingPictures.delete(`${threadId}\n${m.id}`)) {
          const mapped = mapMessage(m, threadId, this.catNames, this.resolveProposal);
          if (mapped) fresh.push(mapped);
        }
        continue;
      }
      const pos = { at: m.timelineOrderAt ?? m.timestamp, seq: ++this.#seenSeq };
      seen.set(m.id, pos);
      const cls = classifyMessage(m);
      const stats = this.#statsOf(threadId);
      if (cls === 'owner') {
        stats.owner.push(m.timestamp);
        stats.ownerLastAt = Math.max(stats.ownerLastAt ?? 0, m.timestamp);
        if (!stats.last || m.timestamp >= stats.last.at) stats.last = { kind: 'owner', at: m.timestamp, catId: null };
      } else if (cls === 'cat') {
        const prevCat = this.#lastCat.get(threadId);
        if (!prevCat || pos.at > prevCat.at || (pos.at === prevCat.at && pos.seq > prevCat.seq)) {
          this.#lastCat.set(threadId, pos);
        }
        const catId = catIdOf(m);
        if (catId) {
          const list = stats.cats.get(catId) ?? [];
          list.push(m.timestamp);
          stats.cats.set(catId, list);
        }
        if (!stats.last || m.timestamp >= stats.last.at) stats.last = { kind: 'cat', at: m.timestamp, catId };
      }
      const mapped = mapMessage(m, threadId, this.catNames, this.resolveProposal);
      if (mapped) fresh.push(mapped);
    }
    if (seen.size > SEEN_PER_THREAD) {
      const drop = [...seen.entries()].sort((a, b) => a[1].at - b[1].at || a[1].seq - b[1].seq).slice(0, seen.size - SEEN_PER_THREAD);
      for (const [id] of drop) seen.delete(id);
    }
    return fresh;
  }

  /**
   * Record a message the owner just sent through the gateway (counted now, before the host's form is read). A
   * send with pictures is not echoed, so its host form is taken in once more when read (see ingest), unless it
   * was taken in already, pictures and all.
   */
  noteOwnerSent(threadId: string, messageId: string, at: number, pictures = false): void {
    const key = `${threadId}\n${messageId}`;
    const known = this.#seen.get(threadId)?.has(messageId) ?? false;
    if (!known) this.ingest(threadId, [{ id: messageId, from: { kind: 'user' }, type: 'user', timestamp: at, content: ' ' }]);
    const thread = this.threads.get(threadId);
    if (thread) thread.unread = 0;
    if (!pictures || (known && !this.#awaitingPictures.has(key))) return;
    this.#awaitingPictures.add(key);
    if (this.#awaitingPictures.size > AWAITING_PICTURES_MAX) this.#awaitingPictures.delete(this.#awaitingPictures.values().next().value!);
  }

  lastOf(threadId: string): ThreadStats['last'] {
    return this.#stats.get(threadId)?.last ?? null;
  }

  /**
   * When the owner last spoke in `threadId`, as far as the gateway knows: the newest of his messages it read
   * or saw arrive, and the host's `ownerLastAt` on any star it was given (kept when the star leaves the list).
   */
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
