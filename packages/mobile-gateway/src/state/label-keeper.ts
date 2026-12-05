import { HOME_LABEL_COLOR, HOME_LABEL_NAME, LEAD_LABEL_NAME, labelIdsNamed } from '../model/labels.js';
import { UpstreamError, type UpstreamClient } from '../upstream/http.js';
import { readLabels } from '../upstream/reads.js';
import type { Logger } from './schedule.js';
import { isListedThread, type GatewayStore, type UpstreamThread } from './store.js';

export interface LabelKeeperOptions {
  readonly upstream: UpstreamClient;
  readonly store: GatewayStore;
  readonly log: Logger;
  /** What home shows may have changed: a labels read settled other ids, or dropped an answered state. */
  readonly onChange?: () => void;
}

type LabelField = 'homeLabelIds' | 'leadLabelIds';

/** While an answered state waits for a labels read, reads are tried again after 1 s, doubling to 60 s. */
const RETRY_FIRST_MS = 1000;
const RETRY_MAX_MS = 60_000;

/**
 * Keeps which of the owner's labels are 「首页」 (pinned to home; `store.homeLabelIds`) and 「指挥」 (a lead
 * conversation; `store.leadLabelIds`), protocol v1 "What the app shows". On every labels read each is
 * every label whose trimmed name is that name now, the host projection's own rule: a renamed label stops
 * meaning anything here, a new one with the name takes over, and two with the same name both count.
 * Only 「首页」 is switched from the phone, and the host does the switching (and any creating).
 *
 * Order: labels reads count in the order they started, and one that started before the last one applied
 * is older news and is dropped. Writes for one conversation go to the host one after another, so their
 * answers cannot cross; a write's answer then wins over any thread read that started before it landed
 * (GatewayStore.upsertThread).
 */
export class LabelKeeper {
  readonly #o: LabelKeeperOptions;
  /** Labels reads started, and the start number of the last one applied. */
  #reads = 0;
  #applied = 0;
  /** Per conversation, the last write queued (settled, never rejecting). */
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

  #settle(field: LabelField, ids: readonly string[]): boolean {
    const now = this.#o.store[field];
    if (now.length === ids.length && now.every((id, i) => id === ids[i])) return false;
    this.#o.store[field] = ids;
    return true;
  }

  /**
   * Re-read the owner's labels (about 2 KB) and settle both by name; throws when the API does not answer.
   * An answered state (`store.pinOverrides`) gives way only to a read that started after it was set.
   */
  async refresh(): Promise<void> {
    const started = ++this.#reads;
    let labels;
    try {
      labels = await readLabels(this.#o.upstream);
    } catch (error) {
      this.#scheduleRetry();
      throw error;
    }
    if (started < this.#applied) return;
    this.#applied = started;
    let changed = this.#settle('homeLabelIds', labelIdsNamed(labels, HOME_LABEL_NAME));
    changed = this.#settle('leadLabelIds', labelIdsNamed(labels, LEAD_LABEL_NAME)) || changed;
    const overrides = this.#o.store.pinOverrides;
    for (const [threadId, o] of overrides) {
      if (o.read >= started) continue;
      overrides.delete(threadId);
      changed = true;
    }
    this.#retryDelay = RETRY_FIRST_MS;
    this.#scheduleRetry(); // an answered state set while this read ran still waits for a newer one
    if (changed) this.#o.onChange?.();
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
   * someone adds meanwhile stays. The store takes the thread as the host returns it, and the labels are
   * read again after a pin and an unpin alike: a pin may have created 「首页」, and the desktop may have
   * renamed one, which changes the ids that count. The host has already applied the write, so a labels
   * read that fails does not fail it: the conversation keeps the answered state in every home until a
   * newer labels read succeeds. False when the host has no such conversation.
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
    try {
      await this.refresh();
    } catch (error) {
      this.#o.store.pinOverrides.set(threadId, { onHome, read: this.#reads });
      this.#o.log('warn', 'mobile gateway: labels unavailable after a pin; reading them again shortly', { error: String(error) });
      this.#scheduleRetry();
    }
    return isListedThread(fresh);
  }
}
