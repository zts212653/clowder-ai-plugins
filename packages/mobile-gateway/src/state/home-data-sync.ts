import { DAY_MS, HOME_DATA_DEBOUNCE_MS, OWNER_TIMES_LIMIT } from '../constants.js';
import { correctedSince, withoutQuiet, withoutStale, withoutWaiting, withVerdict, type HomeData } from '../model/home-data.js';
import { UpstreamError, type UpstreamClient } from '../upstream/http.js';
import { ACTIVITY_WINDOW_DAYS } from '../model/quiet-view.js';
import { readConstellation, readOwnerTimes } from '../upstream/reads.js';
import { KeyedDebounce, type Logger } from './schedule.js';
import type { GatewayStore } from './store.js';

export interface HomeDataSyncOptions {
  readonly upstream: UpstreamClient;
  readonly store: GatewayStore;
  readonly log: Logger;
  /** Something on home may have changed. */
  readonly changed: () => void;
  readonly now?: () => number;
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
  #readSequence = 0;
  #installedSequence = 0;
  /** The owner's last word in every thread the host scores (`#readOwnerTimes`): not yet, being read, taken in. */
  #ownerTimes: 'no' | 'reading' | 'done' = 'no';

  constructor(options: HomeDataSyncOptions) {
    this.#o = options;
    this.#soon = new KeyedDebounce(HOME_DATA_DEBOUNCE_MS, () => this.refresh(), options.log);
  }

  /** Read again shortly (debounced; a read already running is followed by one more). */
  soon(): void {
    this.#soon.trigger('home');
  }

  /** Fence reads already in flight and publish a fresh ranking after the write receipt. */
  settingsChanged(): void {
    this.#edits++;
    this.soon();
  }

  /** Read the host's home data now; never throws. */
  async refresh(): Promise<void> {
    const edits = this.#edits;
    const request = ++this.#readSequence;
    let data;
    try {
      data = await readConstellation(this.#o.upstream);
    } catch (error) {
      this.#note(failureState(error), error);
      return;
    }
    if (edits !== this.#edits || request < this.#installedSequence) return;
    if (!data) return this.#note('unreadable');
    this.#note('ok');
    this.#installedSequence = request;
    this.#o.store.homeData = data;
    this.#o.changed();
    if (this.#ownerTimes === 'no') await this.#readOwnerTimes();
  }

  /**
   * Once per start, after the first good read: where the owner last spoke in every thread he spoke in within
   * the activity window. The gateway starts from each thread's latest page, so in a busy thread his last word
   * lies further back than it read; the corner list's talking slots, and the rooms watched from them, go by
   * that word. A failed read is tried again with the next home read. The home copy stays the regular read's.
   */
  async #readOwnerTimes(): Promise<void> {
    this.#ownerTimes = 'reading';
    let times;
    try {
      times = await this.#ownerTimesFromHost();
    } catch (error) {
      this.#ownerTimes = 'no';
      this.#o.log('warn', 'mobile gateway: owner times unavailable; the next home read tries again', { error: String(error) });
      return;
    }
    if (!times) {
      this.#ownerTimes = 'no';
      return;
    }
    this.#ownerTimes = 'done';
    this.#o.store.noteOwnerTimes(times);
    this.#o.changed();
  }

  /**
   * The host's owner times (`GET /api/home/owner-times`, construction plan item 18): every thread, not ranked.
   * From a host older than that route (404) or answering another shape: the most stars it gives, a window cut
   * by score, so a host that scores more threads than that is logged (beyond them the time comes from the
   * messages read).
   */
  async #ownerTimesFromHost(): Promise<ReadonlyArray<{ threadId: string; ownerLastAt: number | null }> | null> {
    const since = (this.#o.now ?? Date.now)() - ACTIVITY_WINDOW_DAYS * DAY_MS;
    try {
      const times = await readOwnerTimes(this.#o.upstream, since);
      if (times) return times;
    } catch (error) {
      if (!(error instanceof UpstreamError && error.status === 404)) throw error;
    }
    const data = await readConstellation(this.#o.upstream, OWNER_TIMES_LIMIT);
    if (data && data.stars.length >= OWNER_TIMES_LIMIT) {
      this.#o.log('info', `mobile gateway: the host scores more than ${OWNER_TIMES_LIMIT} threads and has no owner times; beyond those, owner times come from the messages read`);
    }
    return data?.stars ?? null;
  }

  /**
   * Not now went through on the host: drop those items from the copy at once, then read the host again.
   * The fence moves even with no copy yet: a read in flight saw the items before they were snoozed.
   */
  snoozed(ids: readonly string[]): void {
    this.#edited((data) => withoutWaiting(data, new Set(ids)));
  }

  /** 「忽略」 went through on the host: the same, for waiting, stale and quiet items alike. */
  dismissed(ids: readonly string[]): void {
    const gone = new Set(ids);
    this.#edited((data) => withoutQuiet(withoutStale(withoutWaiting(data, gone), gone), gone));
  }

  /**
   * His correction of one @ went through on the host, written at `at` (the host's write order: of his corrections
   * of one @, the later write has the larger `at`): it moves in the copy at once (`withVerdict`), unless the copy
   * already shows a correction of his written at or after `at` (this one, or another device's or the desktop's
   * written later and seen first). So an answer that comes back after a later write does not undo it, however
   * the requests were sent. A host older than `at` (null) wrote it too, but says nothing that orders it against
   * what the copy shows: it moves as answered, stamped with the gateway's clock. One device sends one correction
   * of an @ at a time, so its answers come in the order they were written; only another device's or the
   * desktop's correction of the same @ in between can leave the copy on the earlier one until a read succeeds.
   * The host is read again.
   */
  corrected(id: string, needsOwner: boolean, at: number | null): void {
    const now = (this.#o.now ?? Date.now)();
    if (at === null) return this.#edited((data) => withVerdict(data, id, needsOwner, now, now));
    this.#edited((data) => (correctedSince(data, id, at) ? data : withVerdict(data, id, needsOwner, at, now)));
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
