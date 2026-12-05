import { HOME_LABEL_COLOR, HOME_LABEL_NAME, LEAD_LABEL_NAME, labelIdsNamed } from '../model/labels.js';
import { UpstreamError, type UpstreamClient } from '../upstream/http.js';
import { readLabels } from '../upstream/reads.js';
import { KeyedDebounce, type Logger } from './schedule.js';
import { isListedThread, type GatewayStore, type UpstreamThread } from './store.js';

export interface LabelKeeperOptions {
  readonly upstream: UpstreamClient;
  readonly store: GatewayStore;
  readonly log: Logger;
}

type LabelField = 'homeLabelIds' | 'leadLabelIds';

/** After a pin whose labels read failed, the labels are read again this soon. */
const RETRY_MS = 1000;

/**
 * Keeps which of the owner's labels are 「首页」 (pinned to home; `store.homeLabelIds`) and 「指挥」 (a lead
 * conversation; `store.leadLabelIds`), protocol v1 "What the app shows". On every labels read each is
 * every label whose trimmed name is that name now, the host projection's own rule: a renamed label stops
 * meaning anything here, a new one with the name takes over, and two with the same name both count.
 * Only 「首页」 is switched from the phone, and the host does the switching (and any creating).
 */
export class LabelKeeper {
  readonly #o: LabelKeeperOptions;
  /** Bumped whenever an id changes; a labels read only counts if no change landed while it ran. */
  #generation = 0;
  /** Labels reads started; a pin override only yields to a read that started after it was set. */
  #reads = 0;
  readonly #retry: KeyedDebounce;

  constructor(options: LabelKeeperOptions) {
    this.#o = options;
    this.#retry = new KeyedDebounce(RETRY_MS, () => this.refresh(), options.log);
  }

  stop(): void {
    this.#retry.stop();
  }

  #settle(field: LabelField, ids: readonly string[]): void {
    const now = this.#o.store[field];
    if (now.length === ids.length && now.every((id, i) => id === ids[i])) return;
    this.#o.store[field] = ids;
    this.#generation++;
  }

  /** Re-read the owner's labels (about 2 KB) and settle both by name; throws when the API does not answer. */
  async refresh(): Promise<void> {
    const started = ++this.#reads;
    const generation = this.#generation;
    const labels = await readLabels(this.#o.upstream);
    // A read that started before a pin created 「首页」 must not clear it again.
    if (generation !== this.#generation) return;
    this.#settle('homeLabelIds', labelIdsNamed(labels, HOME_LABEL_NAME));
    this.#settle('leadLabelIds', labelIdsNamed(labels, LEAD_LABEL_NAME));
    const overrides = this.#o.store.pinOverrides;
    for (const [threadId, o] of overrides) if (o.read < started) overrides.delete(threadId);
  }

  /**
   * Pin a conversation to home or unpin it: one atomic write on the host, which toggles the label by its
   * name under the owner's label lock (cat-cafe `labelByName`, the same rule as above). A pin adds the
   * first 「首页」 unless the conversation carries one already, and creates 「首页」 when the owner has none;
   * an unpin removes every 「首页」. The gateway never reads and writes back the whole label set, so a label
   * someone adds meanwhile stays. The store takes the thread as the host returns it, and the labels are
   * read again after a pin and an unpin alike: a pin may have created 「首页」, and the desktop may have
   * renamed one, which changes the ids that count. The host has already applied the write, so a labels
   * read that fails does not fail it: the conversation keeps the answered state (`store.pinOverrides`)
   * in every home until a later labels read succeeds, and that read is tried again shortly. False when
   * the host has no such conversation.
   */
  async setOnHome(threadId: string, onHome: boolean): Promise<boolean> {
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
      this.#o.store.pinOverrides.delete(threadId); // read by name after this write: the labels say it now
    } catch (error) {
      this.#o.store.pinOverrides.set(threadId, { onHome, read: this.#reads });
      this.#o.log('warn', 'mobile gateway: labels unavailable after a pin; reading them again shortly', { error: String(error) });
      this.#retry.trigger('labels');
    }
    return isListedThread(fresh);
  }
}
