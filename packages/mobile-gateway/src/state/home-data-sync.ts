import { HOME_DATA_DEBOUNCE_MS } from '../constants.js';
import { withoutStale, withoutWaiting, type HomeData } from '../model/home-data.js';
import { UpstreamError, type UpstreamClient } from '../upstream/http.js';
import { readConstellation } from '../upstream/reads.js';
import { KeyedDebounce, type Logger } from './schedule.js';
import type { GatewayStore } from './store.js';

export interface HomeDataSyncOptions {
  readonly upstream: UpstreamClient;
  readonly store: GatewayStore;
  readonly log: Logger;
  /** Something on home may have changed. */
  readonly changed: () => void;
}

type ReadState = 'ok' | 'missing' | 'notReady' | 'unreadable' | 'failing';

/** Not there yet (an older host, or its reader not wired) is expected for a while: info; the rest: warn. */
const PROBLEM: Record<Exclude<ReadState, 'ok'>, { level: 'info' | 'warn'; message: string }> = {
  missing: { level: 'info', message: 'mobile gateway: the host has no home data yet (GET /api/home/constellation answered 404); home keeps its last copy' },
  notReady: { level: 'info', message: 'mobile gateway: the host home data is not ready yet (503 HOME_CONSTELLATION_NOT_READY); home keeps its last copy' },
  unreadable: { level: 'warn', message: 'mobile gateway: the host answered home data that is not contract v1; home keeps its last copy' },
  failing: { level: 'warn', message: 'mobile gateway: home data unavailable; home keeps its last copy' },
};

/** The host answers 503 `{error: 'HOME_CONSTELLATION_NOT_READY'}` while its reader is not wired. */
function failureState(error: unknown): ReadState {
  if (!(error instanceof UpstreamError)) return 'failing';
  if (error.status === 404) return 'missing';
  const body = error.body as { error?: unknown; code?: unknown } | null;
  if (error.status === 503 && (body?.error === 'HOME_CONSTELLATION_NOT_READY' || body?.code === 'HOME_CONSTELLATION_NOT_READY')) return 'notReady';
  return 'failing';
}

/**
 * Keeps the host's shared home data (stars and waiting items) in the store. It is read at backfill,
 * every minute (the caller's poll), and about a second after anything that changes waiting (an
 * @-mention of the owner, the owner sending, a pin, a Not now), but not for every message: cats talk a
 * lot, so the presenter takes a star's `lastActiveAt` from the gateway's own view as well.
 *
 * When the host does not answer (it is older than the contract, its reader is not wired yet, or it is
 * down), the last good copy stays (none: home says `starsAsOf: null`) and one line is logged per change
 * of state, not per read.
 */
export class HomeDataSync {
  readonly #o: HomeDataSyncOptions;
  readonly #soon: KeyedDebounce;
  #state: ReadState | null = null;
  /** Bumped when the copy is changed here; a read that started before that is dropped (a fresh one follows). */
  #edits = 0;

  constructor(options: HomeDataSyncOptions) {
    this.#o = options;
    this.#soon = new KeyedDebounce(HOME_DATA_DEBOUNCE_MS, () => this.refresh(), options.log);
  }

  /** Read again shortly (debounced; a read already running is followed by one more). */
  soon(): void {
    this.#soon.trigger('home');
  }

  /** Read the host's home data now; never throws. */
  async refresh(): Promise<void> {
    const edits = this.#edits;
    let data;
    try {
      data = await readConstellation(this.#o.upstream);
    } catch (error) {
      this.#note(failureState(error), error);
      return;
    }
    if (!data) return this.#note('unreadable');
    this.#note('ok');
    if (edits !== this.#edits) return;
    this.#o.store.homeData = data;
    this.#o.changed();
  }

  /**
   * Not now went through on the host: drop those items from the copy at once, then read the host again.
   * The fence moves even with no copy yet: a read in flight saw the items before they were snoozed.
   */
  snoozed(ids: readonly string[]): void {
    this.#edited((data) => withoutWaiting(data, new Set(ids)));
  }

  /** 「忽略」 went through on the host: the same, for stale and waiting items alike. */
  dismissed(ids: readonly string[]): void {
    const gone = new Set(ids);
    this.#edited((data) => withoutStale(withoutWaiting(data, gone), gone));
  }

  #edited(edit: (data: HomeData) => HomeData): void {
    this.#edits++;
    const data = this.#o.store.homeData;
    if (data) this.#o.store.homeData = edit(data);
    this.#o.changed();
    this.soon();
  }

  stop(): void {
    this.#soon.stop();
  }

  #note(state: ReadState, error?: unknown): void {
    const previous = this.#state;
    if (state === previous) return;
    this.#state = state;
    if (state !== 'ok') this.#o.log(PROBLEM[state].level, PROBLEM[state].message, error === undefined ? undefined : { error: String(error) });
    else if (previous) this.#o.log('info', 'mobile gateway: home data is back');
  }
}
