import {
  GENERAL_LABEL_COLOR,
  GENERAL_LABEL_NAME,
  HOME_LABEL_COLOR,
  HOME_LABEL_NAME,
  LEAD_LABEL_NAME,
  labelIdsNamed,
  type OwnerLabel,
} from '../model/labels.js';
import { UpstreamError, type UpstreamClient } from '../upstream/http.js';
import { readLabels } from '../upstream/reads.js';
import { SingleFlight, type Logger } from './schedule.js';
import { isListedThread, type GatewayStore, type UpstreamThread } from './store.js';
import { readThreadInto } from './thread-reads.js';

export interface LabelKeeperOptions {
  readonly upstream: UpstreamClient;
  readonly store: GatewayStore;
  readonly log: Logger;
}

/** While a write's state waits for a read that keeps failing: again after 1 s, doubling to 60 s. */
const RETRY_FIRST_MS = 1000;
const RETRY_MAX_MS = 60_000;

/**
 * Keeps which of the owner's labels are 「首页」 (pinned to home; `store.homeLabelIds`) and 「指挥」 (a lead
 * conversation; `store.leadLabelIds`), protocol v1 "What the app shows". On every labels read each is
 * every label whose trimmed name is that name now, the host projection's own rule: a renamed label stops
 * meaning anything here, a new one with the name takes over, and two with the same name both count.
 * Only 「首页」 is switched from the phone, and the host does the switching (and any creating).
 *
 * Two rules keep answers that arrive out of order from undoing newer ones:
 * - Labels reads are single-flight: at most one is in flight, and asks made meanwhile share one more read
 *   right after it. Reads never overlap, so each applies in the order the host served it.
 * - A write the host accepted stands for its conversation (`store.pinOverrides`, see pin-states.ts) until
 *   both its labels and the conversation itself are known as of after it.
 * The store tells Sync about every change it takes in; nothing here publishes.
 */
export class LabelKeeper {
  readonly #o: LabelKeeperOptions;
  /** Labels reads started (a read's number); a write's state remembers the count when it was set. */
  #reads = 0;
  readonly #flight = new SingleFlight(() => this.#read());
  /** Per conversation, the last write's PATCH (settled, never rejecting): writes go to the host one by one. */
  readonly #writes = new Map<string, Promise<unknown>>();
  /** Serialized queue for switching which single conversation carries 「总」. */
  #generalWrite: Promise<unknown> = Promise.resolve();
  #retryTimer: ReturnType<typeof setTimeout> | null = null;
  #retryDelay = RETRY_FIRST_MS;
  #stopped = false;

  constructor(options: LabelKeeperOptions) {
    this.#o = options;
  }

  stop(): void {
    this.#stopped = true;
    if (this.#retryTimer) clearTimeout(this.#retryTimer);
    this.#retryTimer = null;
  }

  /**
   * Read the owner's labels (about 2 KB) and settle both by name. Resolves once a read that started after
   * this call has applied; rejects when that read failed.
   */
  refresh(): Promise<void> {
    return this.#flight.run();
  }

  async #read(): Promise<void> {
    const number = ++this.#reads;
    let labels: OwnerLabel[];
    try {
      labels = await readLabels(this.#o.upstream);
    } catch (error) {
      this.#scheduleRetry();
      throw error;
    }
    const { store } = this.#o;
    store.setLabelIds('homeLabelIds', labelIdsNamed(labels, HOME_LABEL_NAME));
    store.setLabelIds('leadLabelIds', labelIdsNamed(labels, LEAD_LABEL_NAME));
    store.setLabelIds('generalLabelIds', labelIdsNamed(labels, GENERAL_LABEL_NAME));
    store.pinOverrides.labelsRead(number);
    store.generalOverrides.labelsRead(number);
    this.#retryDelay = RETRY_FIRST_MS;
  }

  /** Read a conversation again after a write whose answer was not taken (it may be older than the store). */
  #readThread(threadId: string): void {
    readThreadInto(this.#o.store, this.#o.upstream, threadId).then(
      () => (this.#retryDelay = RETRY_FIRST_MS),
      (error) => {
        this.#o.log('warn', 'mobile gateway: thread read failed', { threadId, error: String(error) });
        this.#scheduleRetry();
      },
    );
  }

  /** While a write's state waits and a read it needs failed: retry what is still missing, with backoff. */
  #scheduleRetry(): void {
    if (this.#stopped || this.#retryTimer || (!this.#o.store.pinOverrides.size && !this.#o.store.generalOverrides.size)) return;
    const delay = this.#retryDelay;
    this.#retryDelay = Math.min(delay * 2, RETRY_MAX_MS);
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = null;
      const waiting = [...this.#o.store.pinOverrides.entries(), ...this.#o.store.generalOverrides.entries()];
      if (waiting.some(([, state]) => !state.labelsAfter)) this.refresh().catch(() => {}); // a failure schedules the next try
      for (const [threadId, state] of waiting) if (state.threadFrom !== null) this.#readThread(threadId);
    }, delay);
    this.#retryTimer.unref?.();
  }

  /**
   * Pin a conversation to home or unpin it: one atomic write on the host, which toggles the label by its
   * name under the owner's label lock (cat-cafe `labelByName`, the same rule as above). A pin adds the
   * first 「首页」 unless the conversation carries one already, and creates 「首页」 when the owner has none;
   * an unpin removes every 「首页」. The gateway never reads and writes back the whole label set, so a label
   * someone adds meanwhile stays. Once the host accepted it, the asked state stands for the conversation
   * and the answer goes out at once; the labels are read next (a pin may have created 「首页」, the desktop
   * may have renamed one), and the conversation too when its answer could not be taken. False when the
   * host has no such conversation.
   */
  setOnHome(threadId: string, onHome: boolean): Promise<boolean> {
    const before = this.#writes.get(threadId) ?? Promise.resolve();
    const write = before.then(() => this.#write(threadId, onHome));
    const settled = write.catch(() => undefined);
    this.#writes.set(threadId, settled);
    void settled.then(() => {
      if (this.#writes.get(threadId) === settled) this.#writes.delete(threadId);
    });
    return write;
  }

  async #write(threadId: string, onHome: boolean): Promise<boolean> {
    const { store, upstream } = this.#o;
    const labelByName = { name: HOME_LABEL_NAME, present: onHome, ...(onHome ? { createIfMissing: { color: HOME_LABEL_COLOR } } : {}) };
    let fresh: UpstreamThread;
    const sent = store.threadsMark();
    try {
      fresh = await upstream.json<UpstreamThread>('PATCH', `/api/threads/${encodeURIComponent(threadId)}`, { labelByName });
    } catch (error) {
      if (error instanceof UpstreamError && error.status === 404) return false;
      throw error;
    }
    const arrived = store.threadsMarkAfterNow();
    // Taken unless another answer for the conversation landed meanwhile; then it is read again, and only a
    // read sent from now on counts as knowing it after this write.
    const taken = store.upsertThread(fresh, sent);
    store.pinOverrides.set(threadId, { onHome, read: this.#reads, threadFrom: taken ? null : arrived });
    if (!taken) this.#readThread(threadId);
    this.refresh().catch((error) => this.#o.log('warn', 'mobile gateway: labels unavailable after a pin; reading them again shortly', { error: String(error) }));
    return isListedThread(fresh);
  }

  /**
   * Make `threadId` the single 「总」 conversation: add 「总」 (creating it if missing) on `threadId` and
   * remove 「总」 from every other conversation currently carrying it. False when `threadId` does not exist.
   */
  setGeneral(threadId: string): Promise<boolean> {
    const write = this.#generalWrite.then(() => this.#writeGeneral(threadId));
    this.#generalWrite = write.catch(() => undefined);
    return write;
  }

  async #writeGeneral(threadId: string): Promise<boolean> {
    const { store, upstream } = this.#o;
    const addLabel = { name: GENERAL_LABEL_NAME, present: true, createIfMissing: { color: GENERAL_LABEL_COLOR } };
    const others = [...store.threads.values()]
      .filter((t) => t.id !== threadId && store.isGeneral(t.id))
      .sort((a, b) => b.lastActiveAt - a.lastActiveAt || a.id.localeCompare(b.id))
      .map((t) => t.id);

    const applyResult = (id: string, onHome: boolean, fresh: UpstreamThread, sent: number) => {
      const arrived = store.threadsMarkAfterNow();
      const taken = store.upsertThread(fresh, sent);
      store.generalOverrides.set(id, { onHome, read: this.#reads, threadFrom: taken ? null : arrived });
      if (!taken) this.#readThread(id);
    };

    const rollbackCleared = async (clearedIds: readonly string[]) => {
      for (const prevId of clearedIds) {
        const rbSent = store.threadsMark();
        try {
          const restored = await upstream.json<UpstreamThread>('PATCH', `/api/threads/${encodeURIComponent(prevId)}`, { labelByName: addLabel });
          applyResult(prevId, true, restored, rbSent);
        } catch (rbError) {
          this.#o.log('warn', 'mobile gateway: failed to restore previous general label after partial failure', { prevId, error: String(rbError) });
          this.#readThread(prevId);
        }
      }
      this.refresh().catch((refreshErr) =>
        this.#o.log('warn', 'mobile gateway: labels unavailable after general rollback; reading them again shortly', { error: String(refreshErr) }),
      );
    };

    // Clear every other thread carrying 「总」 first so a partial failure never creates a dual-tagged 200.
    const clearedIds: string[] = [];
    for (const otherId of others) {
      const clearSent = store.threadsMark();
      try {
        const cleared = await upstream.json<UpstreamThread>('PATCH', `/api/threads/${encodeURIComponent(otherId)}`, {
          labelByName: { name: GENERAL_LABEL_NAME, present: false },
        });
        applyResult(otherId, false, cleared, clearSent);
        clearedIds.push(otherId);
      } catch (error) {
        if (error instanceof UpstreamError && error.status === 404) {
          store.generalOverrides.drop(otherId);
          continue;
        }
        this.#o.log('warn', 'mobile gateway: could not clear previous general label; aborting switch', { otherId, error: String(error) });
        await rollbackCleared(clearedIds);
        throw error;
      }
    }

    let fresh: UpstreamThread;
    const sent = store.threadsMark();
    try {
      fresh = await upstream.json<UpstreamThread>('PATCH', `/api/threads/${encodeURIComponent(threadId)}`, { labelByName: addLabel });
    } catch (error) {
      await rollbackCleared(clearedIds);
      if (error instanceof UpstreamError && error.status === 404) return false;
      throw error;
    }
    applyResult(threadId, true, fresh, sent);
    this.refresh().catch((error) => this.#o.log('warn', 'mobile gateway: labels unavailable after setting general; reading them again shortly', { error: String(error) }));
    return isListedThread(fresh);
  }
}
