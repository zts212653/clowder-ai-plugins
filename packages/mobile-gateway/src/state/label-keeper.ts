import { HOME_LABEL_COLOR, HOME_LABEL_NAME, LEAD_LABEL_NAME, resolveLabelId, withLabel, type OwnerLabel } from '../model/labels.js';
import type { KeyValueStorage } from '../pairing/devices.js';
import { UpstreamError, type UpstreamClient } from '../upstream/http.js';
import { readLabels, readThread } from '../upstream/reads.js';
import type { Logger } from './schedule.js';
import { isListedThread, type GatewayStore, type UpstreamThread } from './store.js';

export const HOME_LABEL_KEY = 'mobile-gateway.home-label.v1';
export const LEAD_LABEL_KEY = 'mobile-gateway.lead-label.v1';
const CAS_ATTEMPTS = 8;

export interface LabelKeeperOptions {
  readonly upstream: UpstreamClient;
  readonly store: GatewayStore;
  readonly storage: KeyValueStorage;
  readonly log: Logger;
}

interface LabelSpec {
  readonly name: string;
  readonly storageKey: string;
  /** Where the current id lives in the store; null there means the owner has no such label. */
  readonly field: 'homeLabelId' | 'leadLabelId';
}

function rememberedIdOf(value: unknown): string | null {
  const id = (value as { labelId?: unknown } | null)?.labelId;
  return typeof id === 'string' && id ? id : null;
}

/**
 * One of the owner's labels, found by name the first time and then remembered by id in plugin storage,
 * so renaming the label keeps its meaning, also across gateway restarts.
 */
class RememberedLabel {
  #loaded: Promise<void> | null = null;
  /** The id kept in plugin storage. Never cleared: a label that comes back (or a read that answered wrong) is still known. */
  #remembered: string | null = null;
  /** Bumped whenever the id changes; a labels read only counts if no change landed while it ran. */
  #generation = 0;

  constructor(
    private readonly spec: LabelSpec,
    private readonly o: LabelKeeperOptions,
  ) {}

  get generation(): number {
    return this.#generation;
  }

  load(): Promise<void> {
    this.#loaded ??= this.o.storage.get(this.spec.storageKey).then(
      (entry) => {
        this.#remembered = rememberedIdOf(entry?.value);
        // Until the labels read confirms it, the remembered id is the best knowledge.
        if (this.o.store[this.spec.field] === null && this.#remembered) this.settle(this.#remembered);
      },
      (error) => {
        this.#loaded = null; // try again on the next refresh
        this.o.log('warn', `mobile gateway: memory of the 「${this.spec.name}」 label unavailable`, { error: String(error) });
      },
    );
    return this.#loaded;
  }

  settle(id: string | null): void {
    if (this.o.store[this.spec.field] === id) return;
    this.o.store[this.spec.field] = id;
    this.#generation++;
  }

  async remember(id: string): Promise<void> {
    if (this.#remembered === id) return;
    this.#remembered = id;
    const key = this.spec.storageKey;
    try {
      for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
        const current = await this.o.storage.get(key);
        // Write the newest id at apply time, so concurrent writes cannot leave an older one behind.
        if ((await this.o.storage.compareAndSet(key, current?.revision ?? null, { labelId: this.#remembered })).applied) return;
      }
      throw new Error(`storage contention on ${key}`);
    } catch (error) {
      this.o.log('warn', `mobile gateway: could not remember the 「${this.spec.name}」 label`, { error: String(error) });
    }
  }

  /** Settle from a labels read that started at `generation`; dropped when the id changed while it ran. */
  async take(labels: readonly OwnerLabel[], generation: number): Promise<void> {
    if (generation !== this.#generation) return;
    const id = resolveLabelId(labels, this.spec.name, this.#remembered);
    this.settle(id);
    if (id) await this.remember(id);
  }
}

/**
 * Keeps which of the owner's labels are 「首页」 (pinned to home; `store.homeLabelId`) and 「指挥」 (a lead
 * conversation; `store.leadLabelId`), protocol v1 "What the app shows". Both come from one labels read.
 * Only the home label is ever created (the first pin), and only the home label is switched from the phone.
 */
export class LabelKeeper {
  readonly #o: LabelKeeperOptions;
  readonly #home: RememberedLabel;
  readonly #lead: RememberedLabel;
  #creating: Promise<string> | null = null;

  constructor(options: LabelKeeperOptions) {
    this.#o = options;
    this.#home = new RememberedLabel({ name: HOME_LABEL_NAME, storageKey: HOME_LABEL_KEY, field: 'homeLabelId' }, options);
    this.#lead = new RememberedLabel({ name: LEAD_LABEL_NAME, storageKey: LEAD_LABEL_KEY, field: 'leadLabelId' }, options);
  }

  /** Re-read the owner's labels (about 2 KB) and settle both labels; throws when the API does not answer. */
  async refresh(): Promise<void> {
    const kept = [this.#home, this.#lead];
    await Promise.all(kept.map((k) => k.load()));
    const generations = kept.map((k) => k.generation);
    const labels = await readLabels(this.#o.upstream);
    await Promise.all(kept.map((k, i) => k.take(labels, generations[i]!)));
  }

  /** The home label id, creating 「首页」 when the owner has none yet (the first pin). */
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
    this.#home.settle(label.id);
    await this.#home.remember(label.id);
    return label.id;
  }

  /**
   * Pin a conversation to home or unpin it. The API replaces a thread's labels as a whole set, so
   * this re-reads the thread (a cached copy could drop a label someone just added), adds or removes
   * only the home label and writes the rest back unchanged; nothing is written when nothing changes.
   * The store takes the thread as the API returns it. False when the API does not have the conversation.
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
