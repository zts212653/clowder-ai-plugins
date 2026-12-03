import { HOME_LABEL_COLOR, HOME_LABEL_NAME, resolveHomeLabelId, withHomeLabel, type OwnerLabel } from '../model/home-label.js';
import type { KeyValueStorage } from '../pairing/devices.js';
import { UpstreamError, type UpstreamClient } from '../upstream/http.js';
import { readLabels, readThread } from '../upstream/reads.js';
import type { Logger } from './schedule.js';
import { isListedThread, type GatewayStore, type UpstreamThread } from './store.js';

export const HOME_LABEL_KEY = 'mobile-gateway.home-label.v1';
const CAS_ATTEMPTS = 8;

export interface HomeLabelKeeperOptions {
  readonly upstream: UpstreamClient;
  readonly store: GatewayStore;
  readonly storage: KeyValueStorage;
  readonly log: Logger;
}

function rememberedIdOf(value: unknown): string | null {
  const id = (value as { labelId?: unknown } | null)?.labelId;
  return typeof id === 'string' && id ? id : null;
}

/**
 * Keeps which of the owner's labels is the home label (protocol v1, "What the app shows"). It is found
 * by name the first time and then remembered by id in plugin storage, so renaming the label keeps the
 * same conversations on home, also across gateway restarts. The current id lives in
 * `store.homeLabelId`; null means the owner has no home label and home is empty.
 */
export class HomeLabelKeeper {
  readonly #o: HomeLabelKeeperOptions;
  #loaded: Promise<void> | null = null;
  /** The id kept in plugin storage. Never cleared: a label that comes back (or a read that answered wrong) is still known. */
  #remembered: string | null = null;
  /** Bumped whenever the home label id changes; a labels read only counts if no change landed while it ran. */
  #generation = 0;
  #creating: Promise<string> | null = null;

  constructor(options: HomeLabelKeeperOptions) {
    this.#o = options;
  }

  #load(): Promise<void> {
    this.#loaded ??= this.#o.storage.get(HOME_LABEL_KEY).then(
      (entry) => {
        this.#remembered = rememberedIdOf(entry?.value);
        // Until the labels read confirms it, the remembered id is the best knowledge.
        if (this.#o.store.homeLabelId === null && this.#remembered) this.#settle(this.#remembered);
      },
      (error) => {
        this.#loaded = null; // try again on the next refresh
        this.#o.log('warn', 'mobile gateway: home label memory unavailable', { error: String(error) });
      },
    );
    return this.#loaded;
  }

  #settle(id: string | null): void {
    if (this.#o.store.homeLabelId === id) return;
    this.#o.store.homeLabelId = id;
    this.#generation++;
  }

  async #remember(id: string): Promise<void> {
    if (this.#remembered === id) return;
    this.#remembered = id;
    try {
      for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
        const current = await this.#o.storage.get(HOME_LABEL_KEY);
        // Write the newest id at apply time, so concurrent writes cannot leave an older one behind.
        if ((await this.#o.storage.compareAndSet(HOME_LABEL_KEY, current?.revision ?? null, { labelId: this.#remembered })).applied) return;
      }
      throw new Error(`storage contention on ${HOME_LABEL_KEY}`);
    } catch (error) {
      this.#o.log('warn', 'mobile gateway: could not remember the home label', { error: String(error) });
    }
  }

  /** Re-read the owner's labels (about 2 KB) and settle the home label; throws when the API does not answer. */
  async refresh(): Promise<string | null> {
    await this.#load();
    const generation = this.#generation;
    const labels = await readLabels(this.#o.upstream);
    if (generation === this.#generation) {
      const id = resolveHomeLabelId(labels, this.#remembered);
      this.#settle(id);
      if (id) await this.#remember(id);
    }
    return this.#o.store.homeLabelId;
  }

  /** The home label id, creating 「首页」 when the owner has none yet (the first 「放进首页」). */
  async ensure(): Promise<string> {
    const existing = await this.refresh();
    if (existing) return existing;
    this.#creating ??= this.#create().finally(() => {
      this.#creating = null;
    });
    return this.#creating;
  }

  async #create(): Promise<string> {
    const label = await this.#o.upstream.json<OwnerLabel | null>('POST', '/api/labels', { name: HOME_LABEL_NAME, color: HOME_LABEL_COLOR });
    if (typeof label?.id !== 'string' || !label.id) throw new UpstreamError(502, label, 'Cat Café created the home label without an id');
    this.#settle(label.id);
    await this.#remember(label.id);
    return label.id;
  }

  /**
   * Put a conversation on home or take it off. The API replaces a thread's labels as a whole set, so
   * this re-reads the thread (a cached copy could drop a label someone just added), adds or removes
   * only the home label and writes the rest back unchanged; nothing is written when nothing changes.
   * The store takes the thread as the API returns it. False when the API does not have the conversation.
   */
  async setOnHome(threadId: string, onHome: boolean): Promise<boolean> {
    const labelId = onHome ? await this.ensure() : await this.refresh();
    const thread = await readThread(this.#o.upstream, threadId);
    if (!thread || !isListedThread(thread)) return false;
    const current = (thread.labels ?? []).filter((id): id is string => typeof id === 'string');
    const next = labelId ? withHomeLabel(current, labelId, onHome) : current;
    const changed = next.length !== current.length || next.some((id, i) => id !== current[i]);
    const fresh = changed
      ? await this.#o.upstream.json<UpstreamThread>('PATCH', `/api/threads/${encodeURIComponent(threadId)}`, { labels: next })
      : thread;
    this.#o.store.upsertThread(fresh);
    return true;
  }
}
