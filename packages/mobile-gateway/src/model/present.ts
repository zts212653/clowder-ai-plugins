import { ALL_PAGE } from '../constants.js';
import type { GatewayStore } from '../state/store.js';
import type { CatRef, Conversation, ConversationStatus, FrontDesk, GroupSlot, Home, NeedsYouItem, TalkingSlot, WorkingItem } from './protocol.js';
import { buildQuietView, descendantsOf, indexThreads, leadingCat, type QuietView, type QuietViewInput, type ThreadIndex } from './quiet-view.js';
import { composeStatus, conversationStatus } from './status.js';

const UNTITLED = '未命名对话';

export function avatarUrl(catId: string): string {
  return `/v1/avatars/${encodeURIComponent(catId)}`;
}

/** The short name on the composer button: the first 「…」 in the title, else the title's start. */
export function shortName(title: string | null): string {
  const t = (title ?? '').trim();
  const bracket = t.match(/「([^」]{1,20})」/);
  if (bracket) return bracket[1]!.trim();
  return t.length > 10 ? `${t.slice(0, 10)}…` : t || UNTITLED;
}

/**
 * What a conversation is doing: a live cat first; else a run the executions list knows about (a run
 * that started before the gateway was watching shows as "在想…" with its ids); else the last
 * finished state; else the last message (a cat spoke last → "刚回", otherwise "安静").
 */
export function statusFor(store: GatewayStore, threadId: string, leadCatId: string | null): ConversationStatus {
  const activities = store.activity.get(threadId);
  const runs = [...store.executions.values()].filter((r) => r.threadId === threadId);
  const pick = () => runs.find((r) => r.catId === leadCatId) ?? [...runs].sort((a, b) => b.startedAt - a.startedAt)[0];
  if (activities && [...activities.values()].some((a) => a.phase === 'active')) {
    const status = conversationStatus(activities, leadCatId, 0);
    if (status.executionId) return status;
    const run = pick();
    return run ? { ...status, executionId: run.executionId, ...(run.invocationId ? { invocationId: run.invocationId } : {}) } : status;
  }
  const run = pick();
  if (run) {
    return composeStatus(
      { phase: 'active', step: null, streaming: false, executionId: run.executionId, invocationId: run.invocationId, at: run.startedAt },
      run.startedAt,
    );
  }
  if (activities?.size) return conversationStatus(activities, leadCatId, 0);
  const last = store.lastOf(threadId);
  if (last?.kind === 'cat') return composeStatus({ phase: 'replied', step: null, streaming: false, executionId: null, invocationId: null, at: last.at }, last.at);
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
  #view: QuietView | null = null;

  constructor(private readonly store: GatewayStore) {
    this.input = store.quietInput();
    this.index = indexThreads(this.input.threads);
    this.#running = new Set(this.input.running.map((r) => r.threadId));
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
    return leadingCat(this.index.byId.get(threadId), this.input.catCounts.get(threadId));
  }

  runningUnder(threadId: string): number {
    return descendantsOf(this.index, threadId).filter((id) => this.#running.has(id)).length;
  }

  status(threadId: string): ConversationStatus {
    return statusFor(this.store, threadId, this.leadCatId(threadId));
  }

  needsYouCount(threadId: string): number {
    return this.store.needsYou.filter((n) => n.conversationId === threadId).length;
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
      needsYou: this.needsYouCount(threadId),
      unread: thread?.unread ?? 0,
      lastHumanAt: this.store.ownerLastAt(threadId),
    };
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

  needsYouItems(): NeedsYouItem[] {
    return this.store.needsYou.map((n) => ({
      id: n.id,
      kind: n.kind,
      conversationId: n.conversationId,
      conversationTitle: n.conversationTitle ?? (this.store.threads.get(n.conversationId)?.title?.trim() || UNTITLED),
      cat: this.cat(n.catId),
      summary: n.summary,
      messageId: n.messageId,
      at: n.at,
      choices: n.choices ? n.choices.map((c) => ({ ...c })) : null,
    }));
  }

  home(): Home {
    const view = this.view;
    const working: WorkingItem[] = view.working.map((w) => ({
      id: w.threadId,
      title: this.store.threads.get(w.threadId)?.title?.trim() || UNTITLED,
      parentId: w.parentId,
      cat: this.cat(w.leadCatId),
      startedAt: w.startedAt,
    }));
    const frontDesk = this.frontDesk();
    let composeTarget: Home['composeTarget'] = null;
    if (frontDesk) composeTarget = { conversationId: frontDesk.conversationId, label: `跟${frontDesk.displayName}说` };
    else if (view.composeTarget) {
      const cat = this.cat(this.leadCatId(view.composeTarget));
      const short = shortName(this.store.threads.get(view.composeTarget)?.title ?? null);
      composeTarget = { conversationId: view.composeTarget, label: cat ? `对「${short} · ${cat.name}」说` : `对「${short}」说` };
    }
    return {
      v: 1,
      serverTime: this.input.now,
      frontDesk,
      needsYou: this.needsYouItems(),
      talking: view.talking.map((slot) => this.#slot(slot)),
      working,
      composeTarget,
    };
  }

  /**
   * The household front desk the app opens into: its name from the front-desk settings (else the
   * conversation title), its duty cat from the settings (else the conversation's leading cat).
   */
  frontDesk(): FrontDesk | null {
    const desk = this.store.frontDesk;
    if (!desk) return null;
    const title = this.store.threads.get(desk.threadId)?.title?.trim();
    return {
      conversationId: desk.threadId,
      displayName: desk.displayName ?? title ?? '前台',
      dutyCat: this.cat(desk.dutyCatId ?? this.leadCatId(desk.threadId)),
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

  /** Second layer "全部": every conversation, most recently active first, paged by offset cursor. */
  all(cursor: string | undefined): { conversations: Conversation[]; nextCursor: string | null } {
    const offset = Math.max(0, Number.parseInt(cursor ?? '0', 10) || 0);
    const ordered = [...this.store.threads.values()].sort((a, b) => b.lastActiveAt - a.lastActiveAt || a.id.localeCompare(b.id));
    const page = ordered.slice(offset, offset + ALL_PAGE);
    const next = offset + page.length;
    return { conversations: page.map((t) => this.conversation(t.id)), nextCursor: next < ordered.length ? String(next) : null };
  }
}
