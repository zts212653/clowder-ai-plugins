import {
  CATS_POLL_MS,
  DAY_MS,
  EXECUTIONS_POLL_MS,
  GROUPS_POLL_MS,
  HOME_DATA_POLL_MS,
  HOME_DEBOUNCE_MS,
  HOME_MIN_INTERVAL_MS,
  STATUS_THROTTLE_MS,
  THREADS_POLL_MS,
} from '../constants.js';
import { Presenter, statusFor } from '../model/present.js';
import { agentEffect, type AgentEvent } from '../model/agent-events.js';
import { mapMessage } from '../model/messages.js';
import { parseUpstreamProposal } from '../model/proposals.js';
import type { ConversationStatus, Message } from '../model/protocol.js';
import { ACTIVITY_WINDOW_DAYS, descendantsOf, leadingCat } from '../model/quiet-view.js';
import { applyActivity, KeyedThrottle, sameStatus, type ActivityEvent } from '../model/status.js';
import type { SseHub } from '../sse/hub.js';
import { UpstreamError, type UpstreamClient } from '../upstream/http.js';
import { readCatOrder, readCats, readExecutions, readGroups, readMessages, readMessagesById, readThreads } from '../upstream/reads.js';
import { MessageIntake, namedMessages } from './message-intake.js';
import type { UpstreamEventName } from '../upstream/socket.js';
import { HomeDataSync } from './home-data-sync.js';
import type { LabelKeeper } from './label-keeper.js';
import { Coalescer, guard, KeyedDebounce, restAfter, SingleFlight, type Logger } from './schedule.js';
import { readThreadInto } from './thread-reads.js';
import { type GatewayStore, type UpstreamThread } from './store.js';

// The gateway shares the API process and starts with it, when the host is busiest. Cat replies carry
// tool events and can be large: at start each recent thread's latest page is read, one thread at a
// time, resting after each read as long as it took. What the corner list counts further back (who
// talked how much in ACTIVITY_WINDOW_DAYS) fills in from live messages; paging every recent thread
// back to the window start (up to 20 pages of 100 each, two threads at once) kept the owner's host
// near fully busy for minutes after a start.
const BACKFILL_PAGE = 30;
const MAX_ROOMS = 300;
/** A live cat with no matching run in the executions list for this long is taken as finished. */
const ORPHAN_ACTIVITY_MS = 8000;
/** A read position request the host could not take (busy, unreachable) is sent again after these waits. */
const READ_RETRY_MS = [2000, 5000, 10000];
/** Per conversation, the most message ids kept as taken by the host (not sent again). */
const READ_TAKEN_MAX = 200;
/**
 * A shown message the host could not take as read yet (still queued: shown in history, not delivered) is
 * asked again after these waits; the phone may never say it again, as nothing it sees changes on delivery.
 */
const READ_NOT_YET_MS = [5000, 15000, 45000, 120000, 300000];

export interface SyncOptions {
  readonly upstream: UpstreamClient;
  readonly store: GatewayStore;
  readonly hub: SseHub;
  /** Which labels are 「首页」 and 「指挥」; refreshed with the threads list. */
  readonly labels: LabelKeeper;
  /** Conversations some paired device has open right now. */
  readonly focused: () => ReadonlySet<string>;
  /** Conversations a paired iPhone has open in the foreground right now. */
  readonly phoneFocused?: () => ReadonlySet<string>;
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
  readonly #messages: MessageIntake;
  readonly #threadMeta: KeyedDebounce;
  readonly #executions: KeyedDebounce;
  /** The host's stars and waiting items. */
  readonly homeData: HomeDataSync;
  readonly #home: Coalescer;
  readonly #status: KeyedThrottle;
  /** Per conversation: the status last sent, or queued to go out. */
  readonly #lastStatus = new Map<string, ConversationStatus>();
  /** Open reply streams: thread → cat → streamId. */
  readonly #streams = new Map<string, Map<string, string>>();
  #lastHomeJson = '';
  #watched = new Set<string>();
  /** Threads shown in home slots (talking conversations and members of talking groups). */
  #slotThreads = new Set<string>();
  // The whole-list reads are single-flight: they never overlap, so each applies in the order the host
  // served it (the poll, the reconnect, the stop route and the debounces all ask through these).
  readonly #cats = new SingleFlight(() => this.#readCats());
  readonly #threads = new SingleFlight(() => this.#readThreads());
  readonly #groups = new SingleFlight(() => this.#readGroups());
  readonly #executionsRead = new SingleFlight(() => this.#readExecutions());

  constructor(options: SyncOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
    const log = options.log;
    this.#messages = new MessageIntake({ upstream: options.upstream, store: options.store, log, fresh: (id, messages) => this.#fresh(id, messages) });
    this.#threadMeta = new KeyedDebounce(500, (id) => this.#refreshThread(id), log);
    this.#executions = new KeyedDebounce(800, () => this.#executionsRead.run(), log);
    this.homeData = new HomeDataSync({ upstream: options.upstream, store: options.store, log, changed: () => this.changed(), now: this.#now });
    // Threads, label ids and pin states: the store tells us whenever they change (whoever changed them).
    options.store.listen(() => this.changed());
    this.#home = new Coalescer(HOME_DEBOUNCE_MS, HOME_MIN_INTERVAL_MS, () => this.#publishHome(), log);
    // A status goes out as the conversation is when it goes, not as it was when it was queued.
    this.#status = new KeyedThrottle((conversationId) => {
      const status = this.#statusNow(conversationId);
      this.#lastStatus.set(conversationId, status);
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
    this.#every(HOME_DATA_POLL_MS, () => this.homeData.soon());
    // Group changes are not announced on the socket.
    this.#every(GROUPS_POLL_MS, () => this.#groups.run().then(() => this.changed()));
    this.#every(THREADS_POLL_MS, () => this.#threads.run());
    this.#every(CATS_POLL_MS, () => this.#cats.run());
    this.changed();
  }

  stop(): void {
    this.#stopped = true;
    for (const t of this.#timers) clearInterval(t);
    for (const waiting of this.#readNotYet.values()) for (const later of waiting.values()) clearTimeout(later.timer);
    this.#readNotYet.clear();
    this.#messages.stop();
    this.#threadMeta.stop();
    this.#executions.stop();
    this.homeData.stop();
    this.#o.labels.stop();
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
    await Promise.all([this.#cats.run(), this.#threads.run(), this.#executionsRead.run(), this.#groups.run(), this.homeData.refresh()]);
    const since = this.#now() - ACTIVITY_WINDOW_DAYS * DAY_MS;
    const recent = [...store.threads.values()].filter((t) => t.lastActiveAt >= since).map((t) => t.id);
    for (const threadId of recent) {
      if (this.#stopped) return;
      const started = Date.now();
      try {
        store.ingest(threadId, (await readMessages(upstream, threadId, BACKFILL_PAGE)).messages);
      } catch (error) {
        // One thread that cannot be read (deleted since the list) is left out, not the whole start retried.
        this.#o.log('warn', 'mobile gateway: backfill read failed', { threadId, error: String(error) });
      }
      await new Promise((r) => setTimeout(r, restAfter(Date.now() - started)).unref?.());
    }
  }

  /** The host's cats as they are now, sorted by desktop `catOrder`: one it no longer lists is gone. */
  async #readCats(): Promise<void> {
    const [cats, catOrder] = await Promise.all([readCats(this.#o.upstream), readCatOrder(this.#o.upstream)]);
    this.#o.store.setCats(cats, catOrder);
  }

  async #readThreads(): Promise<void> {
    const { store, upstream, labels, log } = this.#o;
    const mark = store.threadsMark();
    const beforePoll = new Map<string, Set<string>>();
    for (const [id, list] of this.#unreadIds) beforePoll.set(id, new Set(list));
    const [threads] = await Promise.all([
      readThreads(upstream),
      // At backfill and on every poll: the labels named 「首页」 and 「指挥」 now (a rename moves the meaning).
      labels.refresh().catch((error) => log('warn', 'mobile gateway: labels unavailable', { error: String(error) })),
    ]);
    // Threads written while the list was in flight: the list may be older for them, so read each again.
    const again = store.setThreads(threads, mark);
    for (const t of threads) {
      const prior = beforePoll.get(t.id);
      if (!prior) continue;
      const current = this.#unreadIds.get(t.id);
      if (!current) continue;
      if (t.unreadCount === 0) {
        const after = current.filter((id) => !prior.has(id));
        if (after.length) this.#unreadIds.set(t.id, after);
        else this.#unreadIds.delete(t.id);
      } else if (typeof t.unreadCount === 'number' && current.length > t.unreadCount) {
        const fresh = current.filter((id) => !prior.has(id));
        const keptPrior = current.filter((id) => prior.has(id)).slice(-Math.max(0, t.unreadCount - fresh.length));
        const merged = [...keptPrior, ...fresh];
        if (merged.length) this.#unreadIds.set(t.id, merged);
        else this.#unreadIds.delete(t.id);
      }
    }
    await Promise.all(again.map((id) => readThreadInto(store, upstream, id).catch((error) => log('warn', 'mobile gateway: thread read failed', { error: String(error) }))));
  }

  async #refreshThread(threadId: string): Promise<void> {
    await readThreadInto(this.#o.store, this.#o.upstream, threadId);
  }

  async #readGroups(): Promise<void> {
    try {
      this.#o.store.setGroups(await readGroups(this.#o.upstream));
    } catch (error) {
      this.#o.log('warn', 'mobile gateway: groups unavailable', { error: String(error) });
    }
  }

  async #readExecutions(): Promise<void> {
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
    // At backfill nothing is watched yet and nothing publishes before ready.
    for (const threadId of this.#watched) this.#pushStatus(threadId);
    this.changed();
  }

  /** Newly final messages from the intake: publish them, and re-read the thread itself. */
  #fresh(threadId: string, messages: readonly Message[]): void {
    this.#announce(threadId, messages);
    // The host sends no socket event when a thread's labels change (web menu or a cat's
    // set_thread_metadata). A cat handed a matter labels the thread, then replies: re-read the
    // thread (cheap) so its pin and presentation show without waiting for the slow full-list poll.
    this.#threadMeta.trigger(threadId);
  }

  /** Per conversation: shown message ids waiting to go to the host, in the order the phone said them, and whether one is on its way. */
  readonly #reads = new Map<string, { queue: string[]; running: boolean }>();
  /** Per conversation: ids the host's read position has reached; asking for them again changes nothing. */
  readonly #readTaken = new Map<string, Set<string>>();
  /** Per conversation: cat message ids locally counted as unread while unfocused, oldest first. */
  readonly #unreadIds = new Map<string, string[]>();
  /** Per conversation: shown ids the host could not take as read yet, how many times each was asked again, and its next ask. */
  readonly #readNotYet = new Map<string, Map<string, { asked: number; timer?: ReturnType<typeof setTimeout> }>>();

  /**
   * The phone showed the owner these messages at the end of this conversation, with the app in front
   * (construction plan item 15). Each goes to the host as it is (`PATCH /api/threads/:id/read
   * {upToMessageId}`, as the desktop's read of a message): the host checks it is his to read and delivered,
   * places it in its own visibility order and never moves his position back, so the position ends at the
   * latest of them in the host's order. As on the desktop that position is a watermark: what comes before
   * it in the host's order counts as read; nothing after the latest shown message does. The gateway
   * neither orders messages nor picks a newer one: only ids the phone said are sent, also when the host is
   * asked again. One request per conversation at a time; an id asked for while it is on its way is sent
   * once more after. A host that is busy or unreachable is asked again with the same id after
   * READ_RETRY_MS, then when the phone says it again; one the host cannot take yet (still queued) is asked
   * again after READ_NOT_YET_MS. Then home is read again.
   */
  markRead(threadId: string, seen: readonly string[]): void {
    if (this.#stopped) return;
    let slot = this.#reads.get(threadId);
    if (!slot) this.#reads.set(threadId, (slot = { queue: [], running: false }));
    const taken = this.#readTaken.get(threadId);
    for (const id of seen) if (!taken?.has(id) && !slot.queue.includes(id)) slot.queue.push(id);
    if (slot.running) return;
    if (slot.queue.length === 0) {
      this.#reads.delete(threadId);
      return;
    }
    const running = slot;
    running.running = true;
    void (async () => {
      while (running.queue.length && !this.#stopped) {
        const id = running.queue.shift()!;
        if (!this.#readTaken.get(threadId)?.has(id)) await this.#readUpTo(threadId, id);
      }
      this.#reads.delete(threadId);
      this.homeData.soon();
    })();
  }

  async #readUpTo(threadId: string, messageId: string): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await this.#o.upstream.json<{ advanced?: unknown; caughtUp?: unknown } | null>(
          'PATCH',
          `/api/threads/${encodeURIComponent(threadId)}/read`,
          { upToMessageId: messageId },
        );
        if (res?.advanced === true || res?.caughtUp === true) {
          this.#tookRead(threadId, messageId);
          this.#applyReadAck(threadId, messageId, res.caughtUp === true);
        } else this.#notYetRead(threadId, messageId);
        return;
      } catch (error) {
        const final = error instanceof UpstreamError && error.status < 500;
        if (final || attempt >= READ_RETRY_MS.length || this.#stopped) {
          this.#o.log('warn', 'mobile gateway: could not move the read position', { threadId, messageId, error: String(error) });
          this.#endNotYet(threadId, messageId);
          return;
        }
        await new Promise((r) => setTimeout(r, READ_RETRY_MS[attempt]).unref?.());
      }
    }
  }

  /**
   * Nothing moved: the message is not delivered yet (or not his to read now). Asked again later, a few times, by
   * one chain per message: while its next ask is set, an answer to the phone saying it again starts no other.
   */
  #notYetRead(threadId: string, messageId: string): void {
    let waiting = this.#readNotYet.get(threadId);
    if (!waiting) this.#readNotYet.set(threadId, (waiting = new Map()));
    const later = waiting.get(messageId) ?? { asked: 0 };
    if (later.timer) return;
    if (later.asked >= READ_NOT_YET_MS.length) {
      this.#endNotYet(threadId, messageId);
      this.#o.log('info', 'mobile gateway: the host did not take a shown message as read', { threadId, messageId });
      return;
    }
    later.timer = setTimeout(() => {
      later.timer = undefined;
      this.markRead(threadId, [messageId]);
    }, READ_NOT_YET_MS[later.asked]);
    later.timer.unref?.();
    later.asked += 1;
    waiting.set(messageId, later);
  }

  /** The message's later asks end: taken, refused, given up on, or the gateway stops. */
  #endNotYet(threadId: string, messageId: string): void {
    const waiting = this.#readNotYet.get(threadId);
    const later = waiting?.get(messageId);
    if (later?.timer) clearTimeout(later.timer);
    waiting?.delete(messageId);
    if (waiting?.size === 0) this.#readNotYet.delete(threadId);
  }

  #tookRead(threadId: string, messageId: string): void {
    this.#endNotYet(threadId, messageId);
    let taken = this.#readTaken.get(threadId);
    if (!taken) this.#readTaken.set(threadId, (taken = new Set()));
    taken.add(messageId);
    if (taken.size > READ_TAKEN_MAX) taken.delete(taken.values().next().value!);
  }

  /**
   * The host confirmed the owner's read cursor is at or beyond `messageId` (not necessarily the whole thread).
   * Deduct only locally counted unread arrivals at or before `messageId`, keeping newer arrivals unread;
   * clear remaining pre-existing unread only when `caughtUp` is true and no newer cat message is known.
   */
  #applyReadAck(threadId: string, messageId: string, caughtUp: boolean): void {
    const store = this.#o.store;
    const tracked = this.#unreadIds.get(threadId);
    let coveredCount = 0;
    let remainingCount = 0;
    if (tracked && tracked.length > 0) {
      const remaining: string[] = [];
      for (const id of tracked) {
        if (store.messageAtOrBefore(threadId, id, messageId)) coveredCount += 1;
        else remaining.push(id);
      }
      remainingCount = remaining.length;
      if (remaining.length) this.#unreadIds.set(threadId, remaining);
      else this.#unreadIds.delete(threadId);
    }
    const thread = store.threads.get(threadId);
    if (!thread || thread.unread <= 0) return;
    let next = Math.max(remainingCount, thread.unread - coveredCount);
    if (caughtUp && remainingCount === 0 && store.noNewerCatMessage(threadId, messageId)) {
      next = 0;
    }
    if (next !== thread.unread) {
      thread.unread = next;
      this.changed();
    }
  }

  /** Publish newly final messages to the phone, and count them as unread when nobody has it open. */
  #announce(threadId: string, messages: readonly Message[]): void {
    const focusedNow = this.#o.focused().has(threadId);
    const phoneFocused = this.#o.phoneFocused?.().has(threadId) ?? false;
    const homeRow = this.#o.store.homeRows().includes(threadId);
    const thread = this.#o.store.threads.get(threadId);
    for (const message of messages) {
      let replacesStreamId: string | null = null;
      if (message.author.kind === 'cat') {
        const streams = this.#streams.get(threadId);
        replacesStreamId = streams?.get(message.author.catId) ?? null;
        streams?.delete(message.author.catId);
        if (thread && !focusedNow) {
          thread.unread++;
          let list = this.#unreadIds.get(threadId);
          if (!list) this.#unreadIds.set(threadId, (list = []));
          if (!list.includes(message.id)) {
            list.push(message.id);
            if (list.length > READ_TAKEN_MAX) list.shift();
          }
        }
      }
      if (message.author.kind === 'user' && thread) {
        thread.unread = 0;
        this.#unreadIds.delete(threadId);
      }
      // `message` goes out for the open conversation and, always, for the home rows (stars not folded).
      if (focusedNow || homeRow) this.#o.hub.publish('message', { conversationId: threadId, message, replacesStreamId, phoneFocused });
    }
    // Anyone spoke in a conversation on home (the owner too, from another device): unread and order move with it.
    if (messages.length && this.#o.store.homeData?.stars.some((star) => star.threadId === threadId)) this.homeData.soon();
    this.changed();
  }

  /**
   * The owner sent through the gateway: count it now and echo it with its clientId. A send with pictures is not
   * echoed (an echo could not carry them, and the phone would show the message losing its pictures for a moment):
   * the host's form (the same id, its pictures in `blocks`) is read now and published once, in place of the
   * phone's pending bubble; a read that fails is made good by the next sync, which publishes it the same way.
   */
  ownerSent(
    threadId: string,
    messageId: string,
    clientId: string,
    text: string,
    at: number,
    attachments = false,
    quote: Message['quote'] = null,
  ): void {
    this.#unreadIds.delete(threadId);
    this.#o.store.noteOwnerSent(threadId, messageId, at, attachments);
    if (attachments) this.#messages.read(threadId, [messageId]);
    else this.#echo(threadId, messageId, clientId, text, at, quote);
    this.homeData.soon(); // answering a cat may clear what waits, and the owner spoke: the ranking moves
    this.changed();
  }

  #echo(threadId: string, messageId: string, clientId: string, text: string, at: number, quote: Message['quote'] = null): void {
    const message: Message = {
      id: messageId,
      clientId,
      conversationId: threadId,
      author: { kind: 'user' },
      text,
      at,
      quote,
      blocks: [],
      earlier: [],
      bubbles: [],
      process: null,
    };
    const phoneFocused = this.#o.phoneFocused?.().has(threadId) ?? false;
    this.#o.hub.publish('message', { conversationId: threadId, message, replacesStreamId: null, phoneFocused });
  }

  /** Re-read running executions now (the stop route needs the current catId of an execution). */
  refreshExecutionsNow(): Promise<void> {
    return this.#executionsRead.run();
  }

  /** Make sure a thread the phone asks for is known; false when the API does not have it. */
  async loadThread(threadId: string): Promise<boolean> {
    if (this.#o.store.threads.has(threadId)) return true;
    return (await readThreadInto(this.#o.store, this.#o.upstream, threadId)) !== null;
  }

  /** Something on the quiet view may have changed. */
  changed(): void {
    if (this.#ready) this.#home.trigger();
  }

  #publishHome(): void {
    // A status is also made of the conversation's messages, runs and thread (who the lead is), which
    // change home without an activity; each of those reaches here, so the statuses follow.
    for (const threadId of this.#watched) this.#pushStatus(threadId);
    const presenter = this.presenter();
    const home = presenter.home();
    this.#updateRooms(presenter);
    // Every build has a new time and version; only a change in what home shows is published.
    const { serverTime: _time, run: _run, version: _version, ...rest } = home;
    const json = JSON.stringify(rest);
    if (json === this.#lastHomeJson) return;
    this.#lastHomeJson = json;
    this.#o.hub.publish('home', home);
  }

  /**
   * Rooms: the home rows (stars not folded: their final messages are pushed), open conversations,
   * talking conversations, the member of each talking group the owner spoke in last, and, of the other
   * members and of what was opened from the slots (their running state feeds `working`), the ones alive:
   * active within ACTIVITY_WINDOW_DAYS or with a run now. A lead conversation can have hundreds of
   * children finished long ago, and a hand-made group dozens of conversations; those are not watched. One
   * that starts running again joins at the next executions read (every EXECUTIONS_POLL_MS, sooner on a
   * spawn or commit heard), before the thread list says it is active. Past MAX_ROOMS the ones running
   * now and then the most recently active are kept.
   */
  #updateRooms(presenter = this.presenter()): void {
    const view = presenter.view;
    const index = presenter.index;
    const slots = new Set<string>();
    const shown = new Set<string>();
    for (const slot of view.talking) {
      if (slot.kind === 'conversation') {
        slots.add(slot.threadId);
        shown.add(slot.threadId);
      } else {
        for (const id of slot.memberIds) slots.add(id);
        shown.add(slot.latestId);
      }
    }
    const generalId = this.#o.store.generalThreadId();
    const watched = new Set<string>([...this.#o.store.homeRows(), ...(generalId ? [generalId] : []), ...this.#o.focused(), ...shown]);
    const running = new Set([...this.#o.store.executions.values()].map((e) => e.threadId));
    const since = this.#now() - ACTIVITY_WINDOW_DAYS * DAY_MS;
    const activeAt = (id: string) => index.byId.get(id)?.lastActiveAt ?? 0;
    const isAlive = (id: string) => running.has(id) || activeAt(id) >= since;
    const alive = new Set<string>();
    for (const id of slots) {
      if (!watched.has(id) && isAlive(id)) alive.add(id);
      for (const d of descendantsOf(index, id)) if (!watched.has(d) && isAlive(d)) alive.add(d);
    }
    const newestFirst = [...alive].sort((a, b) => Number(running.has(b)) - Number(running.has(a)) || activeAt(b) - activeAt(a));
    for (const d of newestFirst) {
      if (watched.size >= MAX_ROOMS) break;
      watched.add(d);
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

  #statusNow(threadId: string): ConversationStatus {
    return statusFor(this.#o.store, threadId, this.#leadOf(threadId));
  }

  /** Something it is made of may have changed: queue the conversation's status when it differs. */
  #pushStatus(threadId: string): boolean {
    const status = this.#statusNow(threadId);
    if (sameStatus(this.#lastStatus.get(threadId), status)) return false;
    this.#lastStatus.set(threadId, status);
    this.#status.push(threadId);
    return true;
  }

  #activity(threadId: string, catId: string, event: ActivityEvent): void {
    const cats = this.#o.store.activityOf(threadId);
    cats.set(catId, applyActivity(cats.get(catId), event));
    if (this.#pushStatus(threadId) && (this.#slotThreads.has(threadId) || this.#watched.has(threadId))) this.changed();
  }

  onUpstreamConnected(reconnect: boolean): void {
    if (!reconnect) {
      // Catch up on anything said while the backfill ran, before the socket was listening.
      this.#updateRooms();
      guard(this.#o.log, 'first catch-up', () => this.#messages.catchUpAll(this.#watched));
      this.#executions.trigger('all');
      return;
    }
    // Events may have been lost while disconnected (or the API restarted): tell phones to refetch.
    this.#o.hub.publish('reset', {});
    this.#streams.clear();
    this.#executions.trigger('all');
    this.homeData.soon();
    guard(this.#o.log, 'reconnect refresh', async () => {
      await Promise.all([this.#threads.run(), this.#groups.run()]);
      await this.#messages.catchUpAll(this.#watched);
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
      case 'message_lifecycle_updated': {
        // Read the messages the event names (by id); an event that names none: catch up.
        const named = namedMessages(name, p);
        if (threadId && named.ids.length) this.#messages.read(threadId, named.ids);
        else if (threadId && !named.draft) this.#messages.catchUp(threadId);
        if (name === 'message_lifecycle_updated' && p.commit) this.#executions.trigger('all');
        if (named.mentionsUser) this.homeData.soon();
        return;
      }
      case 'thread_created':
        if (typeof p.id === 'string') {
          this.#o.store.upsertThread(p as unknown as UpstreamThread);
        }
        return;
      case 'thread_updated':
        if (threadId) this.#threadMeta.trigger(threadId);
        return;
      case 'proposal_updated':
        this.#proposalUpdated(payload);
        return;
      case 'owner_attention_changed':
        this.#attentionChanged(payload);
        return;
      case 'thread_attention_changed':
        this.homeData.settingsChanged();
        this.#o.hub.publish('thread_attention_changed', {});
        return;
    }
  }

  #attentionChanged(payload: unknown): void {
    const p = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    const snapshotVersion = typeof p.snapshotVersion === 'number' && Number.isFinite(p.snapshotVersion) ? p.snapshotVersion : null;
    const generatedAt = typeof p.generatedAt === 'number' && Number.isFinite(p.generatedAt) ? p.generatedAt : this.#now();
    this.homeData.soon();
    this.#o.hub.publish('attention', { ...(snapshotVersion !== null ? { snapshotVersion } : {}), generatedAt });
  }

  #proposalUpdated(payload: unknown): void {
    const proposal = parseUpstreamProposal(payload);
    if (!proposal) return;
    this.#o.store.setProposal(proposal);
    this.homeData.soon();
    const threadId = proposal.sourceThreadId;
    const messageId = proposal.cardMessageId;
    if (!threadId || !messageId) return;
    const focusedNow = this.#o.focused().has(threadId);
    const homeRow = this.#o.store.homeRows().includes(threadId);
    if (!focusedNow && !homeRow) return;
    guard(this.#o.log, 'proposal card refresh', async () => {
      const items = await readMessagesById(this.#o.upstream, threadId, [messageId]);
      const raw = items.find((m) => m.id === messageId);
      if (!raw) return;
      const mapped = mapMessage(raw, threadId, this.#o.store.catNames, this.#o.store.resolveProposal);
      if (!mapped) return;
      const phoneFocused = this.#o.phoneFocused?.().has(threadId) ?? false;
      this.#o.hub.publish('message', { conversationId: threadId, message: mapped, replacesStreamId: null, phoneFocused });
    });
  }

  #agentMessage(threadId: string, m: AgentEvent): void {
    const effect = agentEffect(m, this.#now(), (catId) => this.#o.store.cats.get(catId)?.name ?? catId);
    if (!effect) return;
    if (effect.persistedMessageId) {
      this.#messages.read(threadId, [effect.persistedMessageId]);
      return;
    }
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
      this.#messages.catchUp(threadId);
      this.#executions.trigger('all');
    }
  }
}
