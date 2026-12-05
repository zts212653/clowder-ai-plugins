import { HOME_LABEL_COLOR, HOME_LABEL_NAME, LEAD_LABEL_NAME, labelIdsNamed, type OwnerLabel } from '../model/labels.js';
import { UpstreamError, type UpstreamClient } from '../upstream/http.js';
import { readLabels } from '../upstream/reads.js';
import type { Logger } from './schedule.js';
import { isListedThread, type GatewayStore, type UpstreamThread } from './store.js';

export interface LabelKeeperOptions {
  readonly upstream: UpstreamClient;
  readonly store: GatewayStore;
  readonly log: Logger;
  /** What home shows may have changed: a labels read settled other ids, or cleared a write's state. */
  readonly onChange?: () => void;
}

type LabelField = 'homeLabelIds' | 'leadLabelIds';

/** While a write's state waits for a labels read that keeps failing: again after 1 s, doubling to 60 s. */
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
 * - A write the host accepted is the truth for that conversation (`store.pinOverrides`) until a labels
 *   read that started after it succeeds; only such a read clears it.
 */
export class LabelKeeper {
  readonly #o: LabelKeeperOptions;
  /** Labels reads started (a read's number); a write's state remembers the count when it was set. */
  #reads = 0;
  #inFlight: Promise<void> | null = null;
  #next: Promise<void> | null = null;
  /** Per conversation, the last write's PATCH (settled, never rejecting): writes go to the host one by one. */
  readonly #writes = new Map<string, Promise<unknown>>();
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
    // A read already queued has not started yet, even when the one before it just ended: join it.
    if (this.#next) return this.#next;
    if (!this.#inFlight) return this.#read();
    this.#next = this.#inFlight.then(
      () => this.#readNext(),
      () => this.#readNext(),
    );
    return this.#next;
  }

  #readNext(): Promise<void> {
    this.#next = null;
    return this.#read();
  }

  #read(): Promise<void> {
    const number = ++this.#reads;
    const read = (async () => {
      let labels: OwnerLabel[];
      try {
        labels = await readLabels(this.#o.upstream);
      } catch (error) {
        this.#scheduleRetry();
        throw error;
      }
      this.#apply(labels, number);
    })().finally(() => {
      if (this.#inFlight === read) this.#inFlight = null;
    });
    this.#inFlight = read;
    return read;
  }

  #apply(labels: readonly OwnerLabel[], number: number): void {
    let changed = this.#settle('homeLabelIds', labelIdsNamed(labels, HOME_LABEL_NAME));
    changed = this.#settle('leadLabelIds', labelIdsNamed(labels, LEAD_LABEL_NAME)) || changed;
    const overrides = this.#o.store.pinOverrides;
    for (const [threadId, o] of overrides) {
      if (o.read >= number) continue; // set while this read was already under way
      overrides.delete(threadId);
      changed = true;
    }
    this.#retryDelay = RETRY_FIRST_MS;
    if (changed) this.#o.onChange?.();
  }

  #settle(field: LabelField, ids: readonly string[]): boolean {
    const now = this.#o.store[field];
    if (now.length === ids.length && now.every((id, i) => id === ids[i])) return false;
    this.#o.store[field] = ids;
    return true;
  }

  #scheduleRetry(): void {
    if (this.#stopped || this.#retryTimer || !this.#o.store.pinOverrides.size) return;
    const delay = this.#retryDelay;
    this.#retryDelay = Math.min(delay * 2, RETRY_MAX_MS);
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = null;
      this.refresh().catch(() => {}); // a failed read schedules the next try itself
    }, delay);
    this.#retryTimer.unref?.();
  }

  /**
   * Pin a conversation to home or unpin it: one atomic write on the host, which toggles the label by its
   * name under the owner's label lock (cat-cafe `labelByName`, the same rule as above). A pin adds the
   * first 「首页」 unless the conversation carries one already, and creates 「首页」 when the owner has none;
   * an unpin removes every 「首页」. The gateway never reads and writes back the whole label set, so a label
   * someone adds meanwhile stays. Once the host accepted it, the store takes the thread it returned and the
   * asked state stands for the conversation; the answer does not wait for the labels read asked for next
   * (a pin may have created 「首页」, the desktop may have renamed one). False when the host has no such
   * conversation.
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
    const labelByName = { name: HOME_LABEL_NAME, present: onHome, ...(onHome ? { createIfMissing: { color: HOME_LABEL_COLOR } } : {}) };
    let fresh: UpstreamThread;
    try {
      fresh = await this.#o.upstream.json<UpstreamThread>('PATCH', `/api/threads/${encodeURIComponent(threadId)}`, { labelByName });
    } catch (error) {
      if (error instanceof UpstreamError && error.status === 404) return false;
      throw error;
    }
    this.#o.store.upsertThread(fresh);
    this.#o.store.pinOverrides.set(threadId, { onHome, read: this.#reads });
    this.refresh().catch((error) => this.#o.log('warn', 'mobile gateway: labels unavailable after a pin; reading them again shortly', { error: String(error) }));
    return isListedThread(fresh);
  }
}
