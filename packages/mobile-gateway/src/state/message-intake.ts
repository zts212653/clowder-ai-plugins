import type { Message } from '../model/protocol.js';
import type { UpstreamMessage } from '../model/messages.js';
import type { UpstreamClient } from '../upstream/http.js';
import { readAfter, readMessages, readMessagesById } from '../upstream/reads.js';
import { KeyedDebounce, mapLimit, type Logger } from './schedule.js';
import type { GatewayStore } from './store.js';

/** A latest-page read when nothing is known of a thread yet. */
const LATEST_PAGE = 30;
/** A catch-up read: up to this many after the newest known message, a few pages at most. */
const AFTER_PAGE = 100;
const AFTER_MAX_PAGES = 5;
/** Threads caught up at once on (re)connect: the gateway shares the host process, like the backfill. */
const CATCH_UP_CONCURRENCY = 2;

export interface MessageIntakeOptions {
  readonly upstream: UpstreamClient;
  readonly store: GatewayStore;
  readonly log: Logger;
  /** Newly final messages of a thread, in timeline order. */
  readonly fresh: (threadId: string, messages: readonly Message[]) => void;
}

/** A message the host carried in an event: it has an id and a time. */
function isMessage(value: unknown): value is UpstreamMessage {
  const m = value as UpstreamMessage | null;
  return typeof m?.id === 'string' && typeof m.timestamp === 'number';
}

/**
 * How messages come in from the host, reading as little as it can (the owner's instance re-read every
 * watched thread's latest 30 on each reconnect and each message event):
 * - an event that carries its messages (`message_lifecycle_updated`, `messages_delivered`) is taken as
 *   it is; a snapshot still being written is only noted (the store waits for it);
 * - a bare append (`thread_message_appended`) reads just those messages by id, one read per thread for
 *   all ids within the debounce;
 * - a catch-up (a finished turn, an event without its message, a (re)connect) reads only what came after
 *   the newest known message (store.afterCursor), the latest page when nothing is known; on (re)connect
 *   at most two threads at a time.
 */
export class MessageIntake {
  readonly #o: MessageIntakeOptions;
  readonly #appended = new Map<string, Set<string>>();
  readonly #byId: KeyedDebounce;
  readonly #catchUp: KeyedDebounce;

  constructor(options: MessageIntakeOptions) {
    this.#o = options;
    this.#byId = new KeyedDebounce(250, (threadId) => this.#readAppended(threadId), options.log);
    this.#catchUp = new KeyedDebounce(250, (threadId) => this.catchUpNow(threadId), options.log);
  }

  stop(): void {
    this.#byId.stop();
    this.#catchUp.stop();
  }

  /** Messages the host carried in an event. */
  take(threadId: string, messages: readonly unknown[]): void {
    const list = messages.filter(isMessage);
    const fresh = this.#o.store.ingest(threadId, list);
    if (fresh.length) this.#o.fresh(threadId, fresh);
  }

  /** The host says a message was appended (its id, no body). */
  appended(threadId: string, messageId: string): void {
    let ids = this.#appended.get(threadId);
    if (!ids) {
      ids = new Set();
      this.#appended.set(threadId, ids);
    }
    ids.add(messageId);
    this.#byId.trigger(threadId);
  }

  /** Catch up on a thread shortly (debounced per thread). */
  catchUp(threadId: string): void {
    this.#catchUp.trigger(threadId);
  }

  /** Catch up on these threads now, at most CATCH_UP_CONCURRENCY at a time. */
  async catchUpAll(threadIds: Iterable<string>): Promise<void> {
    await mapLimit([...threadIds], CATCH_UP_CONCURRENCY, (threadId) =>
      this.catchUpNow(threadId).catch((error) => this.#o.log('warn', 'mobile gateway: catch-up read failed', { threadId, error: String(error) })),
    );
  }

  async catchUpNow(threadId: string): Promise<void> {
    const { upstream, store } = this.#o;
    const cursor = store.afterCursor(threadId);
    const messages = cursor
      ? await readAfter(upstream, threadId, cursor, { pageSize: AFTER_PAGE, maxPages: AFTER_MAX_PAGES })
      : (await readMessages(upstream, threadId, LATEST_PAGE)).messages;
    this.take(threadId, messages);
  }

  async #readAppended(threadId: string): Promise<void> {
    const ids = this.#appended.get(threadId);
    this.#appended.delete(threadId);
    if (!ids?.size) return;
    this.take(threadId, await readMessagesById(this.#o.upstream, threadId, [...ids]));
  }
}
