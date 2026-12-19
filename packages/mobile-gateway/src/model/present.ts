import { ALL_PAGE } from '../constants.js';
import type { GatewayStore } from '../state/store.js';
import { catHandle } from './cat-handle.js';
import { foldedOf, listedStars, type HomeStar, type HomeWaitingItem } from './home-data.js';
import type { CatRef, Conversation, ConversationStatus, GroupSlot, Home, MentionCat, StaleItem, Star, TalkingSlot, WaitingItem, WorkingItem } from './protocol.js';
import { buildQuietView, descendantsOf, indexThreads, leadingCat, type QuietView, type QuietViewInput, type ThreadIndex } from './quiet-view.js';
import { composeStatus, conversationStatusWithCat } from './status.js';

const UNTITLED = '未命名对话';

/** A cat is at work in it: something under it runs, or its own cat is thinking, working or replying. */
const ACTIVE: ReadonlySet<string> = new Set(['thinking', 'working', 'replying']);
const atWork = (star: Star) => star.running > 0 || ACTIVE.has(star.status.kind);

/**
 * The order home lists its stars in (the owner, 12-05: a conversation with a cat at work belongs on top).
 * Which ones are on home is the host's score; the home rows come first, then the folded ones, and within
 * each a cat at work first, then the most recently active, ties by rank (the score order).
 */
function byActivity(stars: Star[]): Star[] {
  return stars.sort(
    (a, b) =>
      Number(a.folded) - Number(b.folded) ||
      Number(atWork(b)) - Number(atWork(a)) ||
      b.lastActiveAt - a.lastActiveAt ||
      a.rank - b.rank,
  );
}

/**
 * The order home lists its stars in. The host orders home itself (`homeOrder`, construction plan item 15);
 * the folded stars follow, by activity. From a host older than that field, all of them by activity.
 */
function homeOrdered(stars: ReadonlyArray<readonly [Star, number | null]>): Star[] {
  // A host without `homeOrder` (older than it): everything by activity.
  if (!stars.some(([, order]) => order !== null)) return byActivity(stars.map(([star]) => star));
  const rows = stars.filter(([star]) => !star.folded);
  const placed = rows.filter(([, order]) => order !== null).sort(([, a], [, b]) => a! - b!).map(([star]) => star);
  // A row the host has not ranked yet (pinned since its last ranking) follows the ranked ones.
  const unranked = byActivity(rows.filter(([, order]) => order === null).map(([star]) => star));
  return [...placed, ...unranked, ...byActivity(stars.filter(([star]) => star.folded).map(([star]) => star))];
}

export function avatarUrl(catId: string): string {
  return `/v1/avatars/${encodeURIComponent(catId)}`;
}

function catRefOf(store: GatewayStore, catId: string | null): CatRef | null {
  if (!catId) return null;
  const info = store.cats.get(catId);
  return { id: catId, name: info?.name ?? catId, model: info?.model ?? null, avatarUrl: avatarUrl(catId) };
}

/**
 * What a conversation is doing: a live cat first; else a run the executions list knows about (a run
 * that started before the gateway was watching shows as "在想…" with its ids); else the last
 * finished state; else the last message (a cat spoke last → "刚回", otherwise "安静").
 *
 * Also carries `cat` for the exact cat whose run/activity produced this status, so the phone header
 * follows the cat actually running (matching desktop's ExecutionRow / HomeStatusSummary).
 */
export function statusFor(store: GatewayStore, threadId: string, leadCatId: string | null): ConversationStatus {
  const activities = store.activity.get(threadId);
  const runs = [...store.executions.values()]
    .filter((r) => r.threadId === threadId)
    .sort((a, b) => a.startedAt - b.startedAt || a.executionId.localeCompare(b.executionId));
  const runForCat = (catId: string | null) => (catId ? runs.find((r) => r.catId === catId) : undefined);
  const pickRun = (preferredCatId: string | null) => runForCat(preferredCatId) ?? runs[0];
  const withCat = (status: ConversationStatus, catId: string | null): ConversationStatus => {
    const cat = catRefOf(store, catId);
    return cat ? { ...status, cat } : status;
  };
  if (activities && [...activities.values()].some((a) => a.phase === 'active')) {
    const { status, catId } = conversationStatusWithCat(activities, leadCatId, 0);
    if (status.executionId && status.invocationId) return withCat(status, catId);
    // Only fill missing stop ids from a local execution owned by the SAME cat; never borrow another cat's run.
    const run = runForCat(catId);
    const sameExec = run && (!status.executionId || run.executionId === status.executionId);
    const invId = sameExec ? (status.invocationId ?? run.invocationId ?? undefined) : undefined;
    const merged: ConversationStatus = sameExec
      ? {
          ...status,
          executionId: status.executionId ?? run.executionId,
          ...(invId ? { invocationId: invId } : {}),
        }
      : status;
    return withCat(merged, catId);
  }
  const run = pickRun(leadCatId);
  if (run) {
    return withCat(
      composeStatus(
        { phase: 'active', step: null, streaming: false, executionId: run.executionId, invocationId: run.invocationId, at: run.startedAt },
        run.startedAt,
      ),
      run.catId,
    );
  }
  if (activities?.size) return conversationStatusWithCat(activities, leadCatId, 0).status;
  const last = store.lastOf(threadId);
  if (last?.kind === 'cat') {
    return composeStatus({ phase: 'replied', step: null, streaming: false, executionId: null, invocationId: null, at: last.at }, last.at);
  }
  return composeStatus(undefined, last?.at ?? store.threads.get(threadId)?.lastActiveAt ?? 0);
}

/**
 * One presentation pass over a consistent snapshot of the store: the quiet view, the thread index
 * and the running set are computed once and shared by every object it renders.
 */
export class Presenter {
  readonly input: QuietViewInput;
  readonly index: ThreadIndex;
  readonly #running: Set<string>;
  /** Waiting items per conversation (the host's list, after any Not now this gateway passed on). */
  readonly #waiting = new Map<string, number>();
  #view: QuietView | null = null;

  constructor(private readonly store: GatewayStore) {
    this.input = store.quietInput();
    this.index = indexThreads(this.input.threads);
    this.#running = new Set(this.input.running.map((r) => r.threadId));
    for (const w of store.homeData?.waiting ?? []) this.#waiting.set(w.threadId, (this.#waiting.get(w.threadId) ?? 0) + 1);
  }

  get view(): QuietView {
    this.#view ??= buildQuietView(this.input);
    return this.#view;
  }

  cat(catId: string | null): CatRef | null {
    if (!catId) return null;
    const info = this.store.cats.get(catId);
    return { id: catId, name: info?.name ?? catId, model: info?.model ?? null, avatarUrl: avatarUrl(catId) };
  }

  leadCatId(threadId: string): string | null {
    return (
      leadingCat(this.index.byId.get(threadId), this.input.catCounts.get(threadId)) ??
      this.store.homeData?.stars.find((s) => s.threadId === threadId)?.leadCatId ??
      null
    );
  }

  runningUnder(threadId: string): number {
    return descendantsOf(this.index, threadId).filter((id) => this.#running.has(id)).length;
  }

  status(threadId: string): ConversationStatus {
    return statusFor(this.store, threadId, this.leadCatId(threadId));
  }

  conversation(threadId: string): Conversation {
    const thread = this.store.threads.get(threadId);
    return {
      id: threadId,
      title: thread?.title?.trim() || UNTITLED,
      pinned: thread?.pinned ?? false,
      cat: this.cat(this.leadCatId(threadId)),
      status: this.status(threadId),
      running: this.runningUnder(threadId),
      needsYou: this.#waiting.get(threadId) ?? 0,
      unread: thread?.unread ?? 0,
      lastHumanAt: this.store.ownerLastAt(threadId),
      presentation: this.store.isLead(threadId) ? 'lead' : 'plain',
      homePinned: this.store.isOnHome(threadId),
      isGeneral: this.store.isGeneral(threadId),
    };
  }

  /** Routable cats for the @ mention picker, in the desktop's catalog order. */
  mentionCats(): MentionCat[] {
    const all = [...this.store.cats.values()];
    const out: MentionCat[] = [];
    for (const cat of all) {
      if (cat.available === false || cat.mentionPatterns.length === 0) continue;
      let shortName = cat.nickname || cat.displayName;
      if (cat.nickname) {
        const seg = cat.nickname.split(/[·•・(（]/)[0]?.trim();
        if (seg) shortName = seg;
      } else if (cat.breedDisplayName && cat.displayName.startsWith(cat.breedDisplayName)) {
        const rest = cat.displayName.slice(cat.breedDisplayName.length).trim();
        if (rest) shortName = rest;
      }
      const handle = catHandle(cat.id, all) ?? `@${cat.mentionPatterns[0]!.replace(/^@/, '')}`;
      out.push({
        id: cat.id,
        name: shortName,
        displayName: cat.displayName,
        ...(cat.nickname ? { nickname: cat.nickname } : {}),
        model: cat.model,
        defaultModel: cat.defaultModel,
        handle,
        mentionPatterns: [...cat.mentionPatterns],
        ...(cat.breedId ? { breedId: cat.breedId } : {}),
        ...(cat.breedDisplayName ? { breedDisplayName: cat.breedDisplayName } : {}),
        ...(cat.roleDescription ? { roleDescription: cat.roleDescription } : {}),
        avatarUrl: avatarUrl(cat.id),
        isLead: cat.isLead,
      });
    }
    return out;
  }

  groupName(groupId: string): string {
    const group = this.store.groups.find((g) => g.id === groupId);
    if (group?.name) return group.name;
    const first = group?.threadIds.find((id) => this.store.threads.has(id));
    return first ? (this.store.threads.get(first)?.title?.trim() || UNTITLED) : '组';
  }

  #slot(slot: QuietView['talking'][number]): TalkingSlot {
    if (slot.kind === 'conversation') return { kind: 'conversation', ...this.conversation(slot.threadId) };
    const members = slot.memberIds.map((id) => this.conversation(id));
    const group: GroupSlot = {
      kind: 'group',
      id: `group:${slot.groupId}`,
      name: this.groupName(slot.groupId),
      conversationCount: slot.memberIds.length,
      latest: this.conversation(slot.latestId),
      running: slot.runningUnder.length,
      needsYou: members.reduce((n, c) => n + c.needsYou, 0),
      unread: members.reduce((n, c) => n + c.unread, 0),
      lastHumanAt: slot.lastHumanAt,
      pinned: slot.pinned,
    };
    return group;
  }

  #title(threadId: string): string {
    return this.store.threads.get(threadId)?.title?.trim() || UNTITLED;
  }

  /** Home rows and the sky use the host's short name; the title stands in until the status cat wrote one. */
  #starName(star: HomeStar): string {
    return star.name ?? this.#title(star.threadId);
  }

  /**
   * One of the host's stars: the usual conversation plus where it stands on home. Pinning is the live
   * label, so a pin shows (and unfolds) before the host ranks again; `lastActiveAt` also takes the
   * gateway's own knowledge, since the home data is not re-read for every message.
   */
  #star(star: HomeStar): Star {
    const base = this.conversation(star.threadId);
    const seen = Math.max(this.store.threads.get(star.threadId)?.lastActiveAt ?? 0, this.store.lastOf(star.threadId)?.at ?? 0);
    return {
      ...base,
      cat: star.leadCatId ? this.cat(star.leadCatId) : base.cat,
      lastHumanAt: star.ownerLastAt,
      name: this.#starName(star),
      ...(star.homeFields ? { homeFields: star.homeFields } : {}),
      rank: star.rank,
      folded: foldedOf(star, base.homePinned),
      // Read or not is the host's (his read position, on any device); the gateway's own count stands in for an older host.
      unread: star.unread === null ? base.unread : star.unread ? Math.max(1, base.unread) : 0,
      note: star.status ? { text: star.status.text, asOf: star.status.asOf } : null,
      waiting: star.waiting ? { count: star.waiting.count, oldestAt: star.waiting.oldestAt } : null,
      lastActiveAt: Math.max(star.lastActiveAt, seen),
      why: star.why.map((w) => ({ ...w })),
      kids: star.kids.map((k) => ({
        id: k.threadId,
        title: k.title.trim() || UNTITLED,
        lastActiveAt: k.lastActiveAt,
        running: k.running || this.#running.has(k.threadId),
        waiting: k.waiting,
      })),
    };
  }

  /** A waiting (or stale) item, named the way home names its conversation. */
  #item(w: HomeWaitingItem, names: ReadonlyMap<string, string>): WaitingItem {
    const cat = this.cat(w.catId);
    return {
      id: w.id,
      kind: w.kind,
      conversationId: w.threadId,
      conversationName: names.get(w.threadId) ?? this.#title(w.threadId),
      // 「问问」 writes the handle so the owner's reply goes to the cat that asked.
      cat: cat && { ...cat, handle: catHandle(cat.id, this.store.cats.values()) },
      line: w.line,
      text: w.text,
      messageId: w.messageId,
      at: w.at,
      ...(w.after ? { after: { messages: w.after.messages, lastAt: w.after.lastAt } } : {}),
      ...(w.ask ? { ask: w.ask } : {}),
      ...(w.judgement ? { judgement: { ...w.judgement } } : {}),
    };
  }

  #starNames(): Map<string, string> {
    return new Map((this.store.homeData?.stars ?? []).map((s) => [s.threadId, this.#starName(s)] as const));
  }

  /** The waiting items in the host's order. */
  waiting(): WaitingItem[] {
    const names = this.#starNames();
    return (this.store.homeData?.waiting ?? []).map((w) => this.#item(w, names));
  }

  /** The items left waiting for seven days or more, in the host's order. */
  stale(): StaleItem[] {
    const names = this.#starNames();
    return (this.store.homeData?.stale ?? []).map((w) => ({ ...this.#item(w, names), staleSince: w.staleSince }));
  }

  /** The @s that ask nothing of him, oldest first. */
  quiet(): WaitingItem[] {
    const names = this.#starNames();
    return (this.store.homeData?.quiet ?? []).map((w) => this.#item(w, names));
  }

  home(): Home {
    const view = this.view;
    const data = this.store.homeData;
    const working: WorkingItem[] = view.working.map((w) => ({
      id: w.threadId,
      title: this.#title(w.threadId),
      parentId: w.parentId,
      cat: this.cat(w.leadCatId),
      startedAt: w.startedAt,
    }));
    const stars = listedStars(data, this.store.threads);
    // The star the owner spoke in last; among equals the host's order decides.
    const target = stars.reduce<HomeStar | null>((best, s) => (s.ownerLastAt !== null && s.ownerLastAt > (best?.ownerLastAt ?? -Infinity) ? s : best), null);
    const generalId = this.store.generalThreadId();
    return {
      v: 1,
      serverTime: this.input.now,
      run: this.store.run,
      version: this.store.nextHomeVersion(),
      stars: homeOrdered(stars.map((s) => [this.#star(s), s.homeOrder] as const)),
      starsAsOf: data?.generatedAt ?? null,
      waiting: this.waiting(),
      stale: this.stale(),
      quiet: this.quiet(),
      allCount: data?.allCount ?? 0,
      composeTarget: target ? { conversationId: target.threadId, name: this.#starName(target) } : null,
      generalConversationId: generalId,
      generalConversation: generalId ? this.conversation(generalId) : null,
      talking: view.talking.map((slot) => this.#slot(slot)),
      working,
    };
  }

  /** Conversations of one group, the one the owner spoke in last first. */
  group(groupId: string): { group: { id: string; name: string; conversationCount: number }; conversations: Conversation[] } | null {
    const group = this.store.groups.find((g) => g.id === groupId);
    if (!group) return null;
    const members = group.threadIds.filter((id) => this.store.threads.has(id));
    const conversations = members
      .map((id) => this.conversation(id))
      .sort((a, b) => (b.lastHumanAt ?? -1) - (a.lastHumanAt ?? -1) || a.id.localeCompare(b.id));
    return { group: { id: `group:${groupId}`, name: this.groupName(groupId), conversationCount: members.length }, conversations };
  }

  /** Everything opened from this conversation, all the way down: running first, then newest. */
  children(threadId: string): { conversationId: string; total: number; running: number; conversations: Conversation[] } {
    const ids = descendantsOf(this.index, threadId);
    const conversations = ids
      .map((id) => this.conversation(id))
      .sort(
        (a, b) =>
          Number(this.#running.has(b.id)) - Number(this.#running.has(a.id)) ||
          (this.index.byId.get(b.id)?.lastActiveAt ?? 0) - (this.index.byId.get(a.id)?.lastActiveAt ?? 0) ||
          a.id.localeCompare(b.id),
      );
    return { conversationId: threadId, total: ids.length, running: ids.filter((id) => this.#running.has(id)).length, conversations };
  }

  /** Second layer "全部": every conversation, most recently active first, optionally filtered by `q` and paged by offset cursor. */
  all(cursor: string | undefined, query?: string): { conversations: Conversation[]; nextCursor: string | null } {
    const offset = Math.max(0, Number.parseInt(cursor ?? '0', 10) || 0);
    const trimmed = query?.trim().toLowerCase() ?? '';
    const starNames = trimmed ? this.#starNames() : null;
    const ordered = [...this.store.threads.values()]
      .sort((a, b) => b.lastActiveAt - a.lastActiveAt || a.id.localeCompare(b.id))
      .map((t) => this.conversation(t.id));
    const matched = trimmed
      ? ordered.filter((c) => {
          const title = c.title.toLowerCase();
          const starName = starNames?.get(c.id)?.toLowerCase() ?? '';
          const catName = c.cat?.name.toLowerCase() ?? '';
          return title.includes(trimmed) || starName.includes(trimmed) || catName.includes(trimmed);
        })
      : ordered;
    const page = matched.slice(offset, offset + ALL_PAGE);
    const next = offset + page.length;
    return { conversations: page, nextCursor: next < matched.length ? String(next) : null };
  }
}
