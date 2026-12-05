import { HOME_LABEL_COLOR, HOME_LABEL_NAME, LEAD_LABEL_NAME, resolveLabelId, withLabel, type OwnerLabel } from '../model/labels.js';
import { UpstreamError, type UpstreamClient } from '../upstream/http.js';
import { readLabels, readThread } from '../upstream/reads.js';
import type { Logger } from './schedule.js';
import { isListedThread, type GatewayStore, type UpstreamThread } from './store.js';

export interface LabelKeeperOptions {
  readonly upstream: UpstreamClient;
  readonly store: GatewayStore;
  readonly log: Logger;
}

type LabelField = 'homeLabelId' | 'leadLabelId';

/**
 * Keeps which of the owner's labels are 「首页」 (pinned to home; `store.homeLabelId`) and 「指挥」 (a lead
 * conversation; `store.leadLabelId`), protocol v1 "What the app shows". On every labels read each is the
 * label whose trimmed name is that name now, as the desktop finds them: a renamed label stops meaning
 * anything here and a new one with the name takes over. Only 「首页」 is ever created (the first pin), and
 * only 「首页」 is switched from the phone.
 */
export class LabelKeeper {
  readonly #o: LabelKeeperOptions;
  /** Bumped whenever an id changes; a labels read only counts if no change landed while it ran. */
  #generation = 0;
  #creating: Promise<string> | null = null;

  constructor(options: LabelKeeperOptions) {
    this.#o = options;
  }

  #settle(field: LabelField, id: string | null): void {
    if (this.#o.store[field] === id) return;
    this.#o.store[field] = id;
    this.#generation++;
  }

  /** Re-read the owner's labels (about 2 KB) and settle both by name; throws when the API does not answer. */
  async refresh(): Promise<void> {
    const generation = this.#generation;
    const labels = await readLabels(this.#o.upstream);
    // A read that started before the home label was created must not clear it again.
    if (generation !== this.#generation) return;
    this.#settle('homeLabelId', resolveLabelId(labels, HOME_LABEL_NAME));
    this.#settle('leadLabelId', resolveLabelId(labels, LEAD_LABEL_NAME));
  }

  /** The home label id, creating 「首页」 when the owner has none (the first pin). */
  async ensureHome(): Promise<string> {
    await this.refresh();
    const existing = this.#o.store.homeLabelId;
    if (existing) return existing;
    this.#creating ??= this.#createHome().finally(() => {
      this.#creating = null;
    });
    return this.#creating;
  }

  async #createHome(): Promise<string> {
    const label = await this.#o.upstream.json<OwnerLabel | null>('POST', '/api/labels', { name: HOME_LABEL_NAME, color: HOME_LABEL_COLOR });
    if (typeof label?.id !== 'string' || !label.id) throw new UpstreamError(502, label, 'Cat Café created the home label without an id');
    this.#settle('homeLabelId', label.id);
    return label.id;
  }

  /**
   * Pin a conversation to home or unpin it. The API replaces a thread's labels as a whole set, so
   * this re-reads the labels and the thread (a cached copy could drop a label someone just added), adds
   * or removes only the label named 「首页」 now and writes the rest back unchanged; nothing is written
   * when nothing changes. The store takes the thread as the API returns it. False when the API does not
   * have the conversation.
   */
  async setOnHome(threadId: string, onHome: boolean): Promise<boolean> {
    const labelId = onHome ? await this.ensureHome() : await this.refresh().then(() => this.#o.store.homeLabelId);
    const thread = await readThread(this.#o.upstream, threadId);
    if (!thread || !isListedThread(thread)) return false;
    const current = (thread.labels ?? []).filter((id): id is string => typeof id === 'string');
    const next = labelId ? withLabel(current, labelId, onHome) : current;
    const changed = next.length !== current.length || next.some((id, i) => id !== current[i]);
    const fresh = changed
      ? await this.#o.upstream.json<UpstreamThread>('PATCH', `/api/threads/${encodeURIComponent(threadId)}`, { labels: next })
      : thread;
    this.#o.store.upsertThread(fresh);
    return true;
  }
}
