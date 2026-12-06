import type { Message } from '../model/protocol.js';
import { isDraft, type UpstreamMessage } from '../model/messages.js';
import type { UpstreamClient } from '../upstream/http.js';
import { readMessages, readMessagesById, type MessagePage } from '../upstream/reads.js';
import { KeyedDebounce, restAfter, type Logger } from './schedule.js';
import type { GatewayStore } from './store.js';

/** A catch-up reads the thread's latest page: whatever is newest, known or not. */
const LATEST_PAGE = 30;
/** Message reads in flight at once across the whole gateway: it shares the host process, like the backfill. */
const READS_AT_ONCE = 2;
/** Of those, sweeps (every watched thread after a (re)connect) take at most this many. */
const SWEEP_READS_AT_ONCE = 1;

export interface MessageIntakeOptions {
  readonly upstream: UpstreamClient;
  readonly store: GatewayStore;
  readonly log: Logger;
  /** Newly final messages of a thread, in timeline order. */
  readonly fresh: (threadId: string, messages: readonly Message[]) => void;
  /** An older page read by `lookBack` (not taken in as messages: nothing on it is new). */
  readonly older?: (threadId: string, page: MessagePage) => void;
}

/** A message as the host's history gives it: it has an id and a time. */
function isMessage(value: unknown): value is UpstreamMessage {
  const m = value as UpstreamMessage | null;
  return typeof m?.id === 'string' && typeof m.timestamp === 'number';
}

/** What a host message event says: the final messages it names (by id), whether it named only a draft, and whether it @-s the owner. */
export interface NamedMessages {
  readonly ids: readonly string[];
  /** It named only a draft (a reply still being written): nothing to read yet. */
  readonly draft: boolean;
  readonly mentionsUser: boolean;
}

const idOf = (m: unknown) => (m as { id?: unknown } | null)?.id;
const mentions = (m: unknown) => Boolean((m as { mentionsUser?: unknown } | null)?.mentionsUser);
const strings = (values: unknown[]) => values.filter((v): v is string => typeof v === 'string');

/**
 * The messages a host event names. Their bodies in the event are a different projection from
 * `/api/messages` (a lifecycle snapshot has no `type` and no hydrated `replyPreview`), so they are not
 * taken from it: only the ids.
 */
export function namedMessages(event: 'thread_message_appended' | 'messages_delivered' | 'message_lifecycle_updated', p: Record<string, unknown>): NamedMessages {
  switch (event) {
    case 'thread_message_appended':
      return { ids: strings([p.messageId]), draft: false, mentionsUser: mentions(p) };
    case 'messages_delivered': {
      const carried = Array.isArray(p.messages) ? p.messages : [];
      const ids = new Set(strings([...(Array.isArray(p.messageIds) ? p.messageIds : []), ...carried.map(idOf)]));
      return { ids: [...ids], draft: false, mentionsUser: mentions(p) || carried.some(mentions) };
    }
    case 'message_lifecycle_updated': {
      const m = p.message as UpstreamMessage | undefined;
      const draft = typeof m?.id === 'string' && isDraft(m);
      return { ids: draft ? [] : strings([idOf(m)]), draft, mentionsUser: mentions(p) || mentions(m) };
    }
  }
}

/** What one thread's next read covers: its latest page, messages by id, and/or the page before a cursor. */
interface Job {
  latest: boolean;
  /** Read the page before this cursor (`lookBack`). */
  older: string | null;
  /** Part of a sweep: read when nothing else waits for that thread, one at a time, resting in between. */
  sweep: boolean;
  readonly ids: Set<string>;
  readonly done: Promise<void>;
  finish(): void;
}

function newJob(): Job {
  let finish!: () => void;
  const done = new Promise<void>((resolve) => (finish = resolve));
  return { latest: false, older: null, sweep: true, ids: new Set(), done, finish };
}

/**
 * How messages come in from the host, reading as little as it can (the owner's instance re-read every
 * watched thread's latest 30 on each reconnect and each message event). Every message enters through
 * `/api/messages`, the history projection the phone's split and quotes are made from:
 * - an event that names messages (appended, delivered, a final lifecycle update) reads just those, by id;
 * - a catch-up (a finished turn, an event that names none, a (re)connect) reads the latest page.
 * Every read goes through one scheduler: a thread is queued at most once (asks merge), a thread whose
 * read is in flight gets at most one more after it, and at most READS_AT_ONCE reads run across the gateway.
 * A sweep (every watched thread after a (re)connect) reads one thread at a time and rests after each read
 * as long as it took, and never holds back a read an event asked for: a socket that dropped because the
 * host was busy (ping timeout) must not come back to a burst of reads that keeps it busy.
 */
export class MessageIntake {
  readonly #o: MessageIntakeOptions;
  /** Queued, not started; in the order asked. */
  readonly #waiting = new Map<string, Job>();
  readonly #running = new Set<string>();
  #sweepsRunning = 0;
  /** After a sweep read the next one waits until this timer ends the rest (the timer decides, not the clock). */
  #restTimer: NodeJS.Timeout | null = null;
  #pumpQueued = false;
  #stopped = false;
  /** Asks within a short burst (a turn's settle, several appends) share one read. */
  readonly #soon: KeyedDebounce;
  readonly #soonIds = new Map<string, Set<string>>();
  readonly #soonLatest = new Set<string>();

  constructor(options: MessageIntakeOptions) {
    this.#o = options;
    this.#soon = new KeyedDebounce(250, (threadId) => this.#flushSoon(threadId), options.log);
  }

  stop(): void {
    this.#stopped = true;
    this.#soon.stop();
    if (this.#restTimer) clearTimeout(this.#restTimer);
  }

  /** Read these messages shortly, by id (asks within a burst share one read). */
  read(threadId: string, messageIds: readonly string[]): void {
    let ids = this.#soonIds.get(threadId);
    if (!ids) this.#soonIds.set(threadId, (ids = new Set()));
    for (const id of messageIds) ids.add(id);
    this.#soon.trigger(threadId);
  }

  /** Catch up on a thread shortly. */
  catchUp(threadId: string): void {
    this.#soonLatest.add(threadId);
    this.#soon.trigger(threadId);
  }

  /** Catch up on one thread now (through the shared scheduler); resolves once it has been read. */
  catchUpNow(threadId: string): Promise<void> {
    return this.#schedule(threadId, true, [], false);
  }

  /** Sweep: catch up on these threads, gently; resolves once each has been read (through the shared scheduler). */
  async catchUpAll(threadIds: Iterable<string>): Promise<void> {
    await Promise.all([...threadIds].map((threadId) => this.#schedule(threadId, true, [], true)));
  }

  /** Read the page before `cursor`, gently (as a sweep); `older` gets it. Resolves once it has been read or failed. */
  lookBack(threadId: string, cursor: string): Promise<void> {
    return this.#schedule(threadId, false, [], true, cursor);
  }

  async #flushSoon(threadId: string): Promise<void> {
    const latest = this.#soonLatest.delete(threadId);
    const ids = [...(this.#soonIds.get(threadId) ?? [])];
    this.#soonIds.delete(threadId);
    if (latest || ids.length) await this.#schedule(threadId, latest, ids, false);
  }

  #schedule(threadId: string, latest: boolean, ids: readonly string[], sweep: boolean, older: string | null = null): Promise<void> {
    let job = this.#waiting.get(threadId);
    if (!job) this.#waiting.set(threadId, (job = newJob()));
    job.latest ||= latest;
    job.older = older ?? job.older;
    job.sweep &&= sweep; // an event's ask makes a queued sweep read its own
    for (const id of ids) job.ids.add(id);
    // Asks made in the same turn merge before anything starts.
    if (!this.#pumpQueued) {
      this.#pumpQueued = true;
      queueMicrotask(() => {
        this.#pumpQueued = false;
        this.#pump();
      });
    }
    return job.done;
  }

  #pump(): void {
    for (const [threadId, job] of this.#waiting) {
      if (this.#stopped || this.#running.size >= READS_AT_ONCE) return;
      if (this.#running.has(threadId)) continue; // one more follows once its read in flight is done
      const sweep = job.sweep;
      if (sweep && (this.#sweepsRunning >= SWEEP_READS_AT_ONCE || this.#restTimer)) continue;
      this.#waiting.delete(threadId);
      this.#running.add(threadId);
      if (sweep) this.#sweepsRunning++;
      const started = Date.now();
      void this.#run(threadId, job).finally(() => {
        this.#running.delete(threadId);
        if (sweep) {
          this.#sweepsRunning--;
          this.#rest(restAfter(Date.now() - started));
        }
        job.finish();
        this.#pump();
      });
    }
  }

  /** Sweeps rest this long, then the scheduler runs again. */
  #rest(ms: number): void {
    if (this.#restTimer) clearTimeout(this.#restTimer);
    this.#restTimer = setTimeout(() => {
      this.#restTimer = null;
      this.#pump();
    }, ms);
    this.#restTimer.unref?.();
  }

  #take(threadId: string, messages: readonly unknown[]): void {
    const fresh = this.#o.store.ingest(threadId, messages.filter(isMessage));
    if (fresh.length) this.#o.fresh(threadId, fresh);
  }

  async #run(threadId: string, job: Job): Promise<void> {
    const { upstream, log } = this.#o;
    try {
      if (job.latest) {
        const page = await readMessages(upstream, threadId, LATEST_PAGE);
        this.#take(threadId, page.messages);
        for (const m of page.messages) job.ids.delete(m.id);
      }
      if (job.ids.size) this.#take(threadId, await readMessagesById(upstream, threadId, [...job.ids]));
      if (job.older) this.#o.older?.(threadId, await readMessages(upstream, threadId, LATEST_PAGE, job.older));
    } catch (error) {
      log('warn', 'mobile gateway: message read failed', { threadId, error: String(error) });
    }
  }
}
