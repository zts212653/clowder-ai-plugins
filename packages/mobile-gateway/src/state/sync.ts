import {
  CATS_POLL_MS,
  DAY_MS,
  EXECUTIONS_POLL_MS,
  GROUPS_POLL_MS,
  HOME_DEBOUNCE_MS,
  HOME_MIN_INTERVAL_MS,
  NEEDS_YOU_POLL_MS,
  STATUS_THROTTLE_MS,
  THREADS_POLL_MS,
} from '../constants.js';
import { mapNeedsYou } from '../model/needs-you.js';
import { Presenter, statusFor } from '../model/present.js';
import { agentEffect, type AgentEvent } from '../model/agent-events.js';
import type { ConversationStatus, Message } from '../model/protocol.js';
import { ACTIVITY_WINDOW_DAYS, descendantsOf, leadingCat } from '../model/quiet-view.js';
import { applyActivity, KeyedThrottle, sameStatus, type ActivityEvent } from '../model/status.js';
import type { SseHub } from '../sse/hub.js';
import type { UpstreamClient } from '../upstream/http.js';
import { readCats, readDecisions, readExecutions, readGroups, readMessages, readSince, readThread, readThreads } from '../upstream/reads.js';
import type { UpstreamEventName } from '../upstream/socket.js';
import type { HomeLabelKeeper } from './home-label-keeper.js';
import { Coalescer, guard, KeyedDebounce, mapLimit, type Logger } from './schedule.js';
import { toCatInfo, type GatewayStore, type UpstreamThread } from './store.js';

// The gateway shares the API process: read history gently (cat replies carry tool events and can be large).
const BACKFILL_CONCURRENCY = 2;
const BACKFILL_PAGE = 100;
const BACKFILL_MAX_PAGES = 20;
const REFRESH_PAGE = 30;
const MAX_ROOMS = 300;
/** A live cat with no matching run in the executions list for this long is taken as finished. */
const ORPHAN_ACTIVITY_MS = 8000;

export interface SyncOptions {
  readonly upstream: UpstreamClient;
  readonly store: GatewayStore;
  readonly hub: SseHub;
  /** Which label is home; refreshed with the threads list. */
  readonly homeLabel: HomeLabelKeeper;
  /** Conversations some paired device has open right now. */
  readonly focused: () => ReadonlySet<string>;
  readonly setRooms: (rooms: ReadonlySet<string>) => void;
  readonly log: Logger;
  readonly now?: () => number;
}

export class Sync {
  readonly #o: SyncOptions;
  readonly #now: () => number;
  #ready = false;
  #readyWaiters: Array<() => void> = [];
  #stopped = false;
  readonly #timers: NodeJS.Timeout[] = [];
  readonly #messages: KeyedDebounce;
  readonly #threadMeta: KeyedDebounce;
  readonly #executions: KeyedDebounce;
  readonly #needsYou: KeyedDebounce;
  readonly #home: Coalescer;
  readonly #status: KeyedThrottle<ConversationStatus>;
  readonly #lastStatus = new Map<string, ConversationStatus>();
  /** Open reply streams: thread → cat → streamId. */
  readonly #streams = new Map<string, Map<string, string>>();
  #lastHomeJson = '';
  #watched = new Set<string>();
  /** Threads shown in home slots (talking conversations and members of talking groups). */
  #slotThreads = new Set<string>();

  constructor(options: SyncOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
    const log = options.log;
    this.#messages = new KeyedDebounce(250, (id) => this.#refreshMessages(id), log);
    this.#threadMeta = new KeyedDebounce(500, (id) => this.#refreshThread(id), log);
    this.#executions = new KeyedDebounce(800, () => this.#refreshExecutions(), log);
    this.#needsYou = new KeyedDebounce(800, () => this.#refreshNeedsYou(), log);
    this.#home = new Coalescer(HOME_DEBOUNCE_MS, HOME_MIN_INTERVAL_MS, () => this.#publishHome(), log);
    this.#status = new KeyedThrottle((conversationId, status) => {
      this.#o.hub.publish('status', { conversationId, status });
    }, STATUS_THROTTLE_MS);
  }

  get ready(): boolean {
    return this.#ready;
  }

  /** Resolves once the first backfill finished, or after `timeoutMs`. */
  whenReady(timeoutMs: number): Promise<boolean> {
    if (this.#ready) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(this.#ready), timeoutMs);
      timer.unref?.();
      this.#readyWaiters.push(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  presenter(): Presenter {
    return new Presenter(this.#o.store);
  }

  /** Backfill from REST (retrying until the API answers), then keep the periodic reconciliations. */
  async start(): Promise<void> {
    for (let attempt = 0; !this.#stopped; attempt++) {
      try {
        await this.backfill();
        break;
      } catch (error) {
        this.#o.log('warn', 'mobile gateway: backfill failed, retrying', { error: String(error), attempt });
        await new Promise((r) => setTimeout(r, Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5))).unref?.());
      }
    }
    if (this.#stopped) return;
    this.#ready = true;
    for (const waiter of this.#readyWaiters.splice(0)) waiter();
    this.#every(EXECUTIONS_POLL_MS, () => this.#executions.trigger('all'));
    this.#every(NEEDS_YOU_POLL_MS, () => this.#needsYou.trigger('all'));
    // Group changes are not announced on the socket.
    this.#every(GROUPS_POLL_MS, () => this.#refreshGroups().then(() => this.changed()));
    this.#every(THREADS_POLL_MS, () => this.#refreshThreads().then(() => this.changed()));
    this.#every(CATS_POLL_MS, () => this.#refreshCats());
    this.changed();
  }

  stop(): void {
    this.#stopped = true;
    for (const t of this.#timers) clearInterval(t);
    this.#messages.stop();
    this.#threadMeta.stop();
    this.#executions.stop();
    this.#needsYou.stop();
    this.#home.stop();
    this.#status.dispose();
  }

  #every(ms: number, fn: () => unknown): void {
    const timer = setInterval(() => guard(this.#o.log, 'periodic refresh', fn), ms);
    timer.unref?.();
    this.#timers.push(timer);
  }

  async backfill(): Promise<void> {
    const { upstream, store } = this.#o;
    await upstream.session();
    await Promise.all([this.#refreshCats(), this.#refreshThreads(), this.#refreshExecutions(false), this.#refreshGroups(), this.#refreshNeedsYou(false)]);
    const since = this.#now() - ACTIVITY_WINDOW_DAYS * DAY_MS;
    const recent = [...store.threads.values()].filter((t) => t.lastActiveAt >= since).map((t) => t.id);
    await mapLimit(recent, BACKFILL_CONCURRENCY, (threadId) =>
      readSince(upstream, threadId, since, {
        pageSize: BACKFILL_PAGE,
        maxPages: BACKFILL_MAX_PAGES,
        onPage: (messages) => store.ingest(threadId, messages),
        stopped: () => this.#stopped,
      }),
    );
  }

  async #refreshCats(): Promise<void> {
    for (const cat of await readCats(this.#o.upstream)) if (typeof cat?.id === 'string') this.#o.store.cats.set(cat.id, toCatInfo(cat));
  }

  async #refreshThreads(): Promise<void> {
    const { store, upstream, homeLabel, log } = this.#o;
    const mark = store.threadsMark();
    const [threads] = await Promise.all([
      readThreads(upstream),
      // At backfill and on every poll: a label renamed since is still found by its remembered id.
      homeLabel.refresh().catch((error) => log('warn', 'mobile gateway: labels unavailable', { error: String(error) })),
    ]);
    store.setThreads(threads, mark);
  }

  async #refreshThread(threadId: string): Promise<void> {
    const mark = this.#o.store.threadsMark();
    const thread = await readThread(this.#o.upstream, threadId);
    if (thread) this.#o.store.upsertThread(thread, mark);
    else this.#o.store.threads.delete(threadId);
    this.changed();
  }

  /** Lead conversations (on home: they carry the home label): their final messages always reach the phone. */
  #isLead(threadId: string): boolean {
    return this.#o.store.isOnHome(threadId);
  }

  async #refreshGroups(): Promise<void> {
    try {
      this.#o.store.setGroups(await readGroups(this.#o.upstream));
    } catch (error) {
      this.#o.log('warn', 'mobile gateway: groups unavailable', { error: String(error) });
    }
  }

  async #refreshExecutions(publish = true): Promise<void> {
    const { store } = this.#o;
    store.setExecutions(await readExecutions(this.#o.upstream));
    // A `done` we did not hear (socket gap): a live cat with no run left has finished.
    const now = this.#now();
    for (const [threadId, cats] of store.activity) {
      for (const [catId, activity] of cats) {
        if (activity.phase !== 'active' || now - activity.at < ORPHAN_ACTIVITY_MS) continue;
        const stillRunning = [...store.executions.values()].some((e) => e.threadId === threadId && e.catId === catId);
        if (!stillRunning) cats.set(catId, applyActivity(activity, { type: 'done', at: now }));
      }
    }
    if (publish) {
      for (const threadId of this.#watched) this.#pushStatus(threadId);
      this.changed();
    }
  }

  async #refreshNeedsYou(publish = true): Promise<void> {
    try {
      this.#o.store.needsYou = mapNeedsYou(await readDecisions(this.#o.upstream));
    } catch (error) {
      this.#o.log('warn', 'mobile gateway: needs-you unavailable', { error: String(error) });
      return;
    }
    if (publish) this.changed();
  }

  async #refreshMessages(threadId: string): Promise<void> {
    const fresh = this.#o.store.ingest(threadId, (await readMessages(this.#o.upstream, threadId, REFRESH_PAGE)).messages);
    if (!fresh.length) return;
    this.#announce(threadId, fresh);
    // The host sends no socket event when a thread's labels change (web menu or a cat's
    // set_thread_metadata). A cat handed a matter labels the thread, then replies: re-read the
    // thread (cheap) so it reaches home without waiting for the slow full-list poll.
    this.#threadMeta.trigger(threadId);
  }

  /** Publish newly final messages to the phone, and count them as unread when nobody has it open. */
  #announce(threadId: string, messages: readonly Message[]): void {
    const focusedNow = this.#o.focused().has(threadId);
    const thread = this.#o.store.threads.get(threadId);
    for (const message of messages) {
      let replacesStreamId: string | null = null;
      if (message.author.kind === 'cat') {
        const streams = this.#streams.get(threadId);
        replacesStreamId = streams?.get(message.author.catId) ?? null;
        streams?.delete(message.author.catId);
        if (thread && !focusedNow) thread.unread++;
      }
      if (message.author.kind === 'user' && thread) thread.unread = 0;
      // `message` goes out for the open conversation and, always, for lead conversations.
      if (focusedNow || this.#isLead(threadId)) this.#o.hub.publish('message', { conversationId: threadId, message, replacesStreamId });
    }
    this.changed();
  }

  /** The owner sent through the gateway: count it now and echo it with its clientId. */
  ownerSent(threadId: string, messageId: string, clientId: string, text: string, at: number): void {
    this.#o.store.noteOwnerSent(threadId, messageId, at);
    const message: Message = {
      id: messageId,
      clientId,
      conversationId: threadId,
      author: { kind: 'user' },
      text,
      at,
      quote: null,
      blocks: [],
      earlier: [],
      bubbles: [],
      process: null,
    };
    this.#o.hub.publish('message', { conversationId: threadId, message, replacesStreamId: null });
    this.#needsYou.trigger('all');
    this.changed();
  }

  /** Re-read running executions now (the stop route needs the current catId of an execution). */
  refreshExecutionsNow(): Promise<void> {
    return this.#refreshExecutions();
  }

  /** Make sure a thread the phone asks for is known; false when the API does not have it. */
  async loadThread(threadId: string): Promise<boolean> {
    if (this.#o.store.threads.has(threadId)) return true;
    const thread = await readThread(this.#o.upstream, threadId);
    if (!thread) return false;
    this.#o.store.upsertThread(thread);
    return this.#o.store.threads.has(threadId);
  }

  /** Something on the quiet view may have changed. */
  changed(): void {
    if (this.#ready) this.#home.trigger();
  }

  #publishHome(): void {
    const presenter = this.presenter();
    const home = presenter.home();
    this.#updateRooms(presenter);
    const { serverTime: _ignored, ...rest } = home;
    const json = JSON.stringify(rest);
    if (json === this.#lastHomeJson) return;
    this.#lastHomeJson = json;
    this.#o.hub.publish('home', home);
  }

  /**
   * Rooms: lead conversations (always: home lists them and their final messages are pushed), open
   * conversations, talking conversations, members of talking groups, and everything opened from
   * the slots (their running state feeds `working`).
   */
  #updateRooms(presenter = this.presenter()): void {
    const view = presenter.view;
    const index = presenter.index;
    const slots = new Set<string>();
    for (const slot of view.talking) {
      if (slot.kind === 'conversation') slots.add(slot.threadId);
      else for (const id of slot.memberIds) slots.add(id);
    }
    const leads = [...view.lines, ...view.olderLines].map((l) => l.threadId);
    const watched = new Set<string>([...leads, ...this.#o.focused(), ...slots]);
    for (const id of slots) {
      for (const d of descendantsOf(index, id)) {
        if (watched.size >= MAX_ROOMS) break;
        watched.add(d);
      }
    }
    this.#slotThreads = slots;
    this.#watched = watched;
    this.#o.setRooms(new Set([...watched].map((id) => `thread:${id}`)));
  }

  /** Focus changes join the newly open conversation's room right away. */
  focusChanged(): void {
    this.#updateRooms();
  }

  #leadOf(threadId: string): string | null {
    const store = this.#o.store;
    return leadingCat(store.threads.get(threadId), store.catCountsFor(threadId));
  }

  #pushStatus(threadId: string): void {
    const status = statusFor(this.#o.store, threadId, this.#leadOf(threadId));
    if (sameStatus(this.#lastStatus.get(threadId), status)) return;
    this.#lastStatus.set(threadId, status);
    this.#status.push(threadId, status);
    if (this.#slotThreads.has(threadId) || this.#watched.has(threadId) || this.#isLead(threadId)) this.changed();
  }

  #activity(threadId: string, catId: string, event: ActivityEvent): void {
    const cats = this.#o.store.activityOf(threadId);
    cats.set(catId, applyActivity(cats.get(catId), event));
    this.#pushStatus(threadId);
  }

  onUpstreamConnected(reconnect: boolean): void {
    if (!reconnect) {
      // Catch up on anything said while the backfill ran, before the socket was listening.
      this.#updateRooms();
      for (const id of this.#watched) this.#messages.trigger(id);
      this.#executions.trigger('all');
      return;
    }
    // Events may have been lost while disconnected (or the API restarted): tell phones to refetch.
    this.#o.hub.publish('reset', {});
    this.#streams.clear();
    this.#executions.trigger('all');
    this.#needsYou.trigger('all');
    guard(this.#o.log, 'reconnect refresh', async () => {
      await Promise.all([this.#refreshThreads(), this.#refreshGroups()]);
      for (const id of this.#watched) this.#messages.trigger(id);
      this.changed();
    });
  }

  onUpstreamEvent(name: UpstreamEventName, payload: unknown): void {
    const p = (payload ?? {}) as Record<string, unknown>;
    const threadId = typeof p.threadId === 'string' ? p.threadId : undefined;
    switch (name) {
      case 'agent_message':
        if (threadId) this.#agentMessage(threadId, p as AgentEvent);
        return;
      case 'spawn_started': {
        if (!threadId) return;
        const invocationId = typeof p.invocationId === 'string' ? p.invocationId : null;
        for (const catId of Array.isArray(p.targetCats) ? p.targetCats : [])
          if (typeof catId === 'string') this.#activity(threadId, catId, { type: 'spawn', at: this.#now(), executionId: invocationId });
        this.#executions.trigger('all');
        return;
      }
      case 'thread_message_appended':
      case 'messages_delivered':
        if (threadId) this.#messages.trigger(threadId);
        if (p.mentionsUser) this.#needsYou.trigger('all');
        return;
      case 'message_lifecycle_updated':
        if (threadId) this.#messages.trigger(threadId);
        if (p.commit) this.#executions.trigger('all');
        if (p.mentionsUser) this.#needsYou.trigger('all');
        return;
      case 'thread_created':
        if (typeof p.id === 'string') {
          this.#o.store.upsertThread(p as unknown as UpstreamThread);
          this.changed();
        }
        return;
      case 'thread_updated':
        if (threadId) this.#threadMeta.trigger(threadId);
        return;
    }
  }

  #agentMessage(threadId: string, m: AgentEvent): void {
    const effect = agentEffect(m, this.#now(), (catId) => this.#o.store.cats.get(catId)?.name ?? catId);
    if (!effect) return;
    if (effect.activity) this.#activity(threadId, effect.catId, effect.activity);
    if (effect.text && this.#o.focused().has(threadId)) {
      let streams = this.#streams.get(threadId);
      if (!streams) {
        streams = new Map();
        this.#streams.set(threadId, streams);
      }
      let streamId = streams.get(effect.catId);
      if (!streamId) {
        streamId = `stream_${effect.text.streamKey || this.#now().toString(36)}_${effect.catId}`;
        streams.set(effect.catId, streamId);
      }
      this.#o.hub.publish(
        'delta',
        { conversationId: threadId, streamId, catId: effect.catId, text: effect.text.content, mode: effect.text.mode },
        { focus: threadId },
      );
    }
    if (effect.settle) {
      this.#messages.trigger(threadId);
      this.#executions.trigger('all');
    }
  }
}
