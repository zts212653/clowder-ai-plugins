/** Small timer helpers; every callback is guarded so nothing escapes into the shared worker. */

export type Logger = (level: 'debug' | 'info' | 'warn' | 'error', message: string, fields?: Record<string, unknown>) => void;

export function guard(log: Logger, what: string, work: () => unknown): void {
  try {
    const result = work();
    if (result && typeof (result as Promise<unknown>).catch === 'function')
      (result as Promise<unknown>).catch((error) => log('warn', `mobile gateway: ${what} failed`, { error: String(error) }));
  } catch (error) {
    log('warn', `mobile gateway: ${what} failed`, { error: String(error) });
  }
}

/** Per-key trailing debounce; a call while the work runs schedules one more run afterwards. */
export class KeyedDebounce {
  readonly #timers = new Map<string, NodeJS.Timeout>();
  readonly #running = new Map<string, Promise<void>>();
  readonly #again = new Set<string>();
  #stopped = false;

  constructor(
    private readonly delayMs: number,
    private readonly work: (key: string) => Promise<void>,
    private readonly log: Logger,
  ) {}

  trigger(key: string): void {
    if (this.#stopped) return;
    if (this.#running.has(key)) {
      this.#again.add(key);
      return;
    }
    if (this.#timers.has(key)) return;
    const timer = setTimeout(() => {
      this.#timers.delete(key);
      this.#run(key);
    }, this.delayMs);
    timer.unref?.();
    this.#timers.set(key, timer);
  }

  #run(key: string): void {
    if (this.#stopped) return;
    const run = this.work(key)
      .catch((error) => this.log('warn', 'mobile gateway: refresh failed', { key, error: String(error) }))
      .finally(() => {
        this.#running.delete(key);
        if (this.#again.delete(key)) this.trigger(key);
      });
    this.#running.set(key, run);
  }

  stop(): void {
    this.#stopped = true;
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
  }
}

/** Debounce, then at most one run per interval (trailing). */
export class Coalescer {
  #timer: NodeJS.Timeout | null = null;
  #lastRun = 0;
  #stopped = false;

  constructor(
    private readonly debounceMs: number,
    private readonly minIntervalMs: number,
    private readonly run: () => void,
    private readonly log: Logger,
  ) {}

  trigger(): void {
    if (this.#stopped || this.#timer) return;
    const wait = Math.max(this.debounceMs, this.#lastRun + this.minIntervalMs - Date.now());
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.#lastRun = Date.now();
      guard(this.log, 'coalesced run', this.run);
    }, wait);
    this.#timer.unref?.();
  }

  stop(): void {
    this.#stopped = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
  }
}

/** After a background read, rest at least this long before the next one. */
export const BACKGROUND_MIN_REST_MS = 25;

/**
 * How long background reads rest after one that took `elapsedMs`: as long as it took. The gateway shares
 * the host's process, so the busier the host (the slower it answers), the slower the gateway reads.
 */
export function restAfter(elapsedMs: number): number {
  return Math.max(BACKGROUND_MIN_REST_MS, elapsedMs);
}

/**
 * At most one run of `work` at a time. An ask while one runs shares a single run right after it (asks
 * made before that one starts join it), and resolves once a run that started after the ask has ended.
 * Reads that never overlap apply in the order the host served them.
 */
export class SingleFlight {
  #running: Promise<void> | null = null;
  #queued: Promise<void> | null = null;

  constructor(private readonly work: () => Promise<void>) {}

  run(): Promise<void> {
    if (this.#queued) return this.#queued;
    if (!this.#running) return this.#start();
    const queued = this.#running.then(
      () => this.#startQueued(),
      () => this.#startQueued(),
    );
    this.#queued = queued;
    return queued;
  }

  #startQueued(): Promise<void> {
    this.#queued = null;
    return this.#start();
  }

  #start(): Promise<void> {
    const running = this.work().finally(() => {
      if (this.#running === running) this.#running = null;
    });
    this.#running = running;
    return running;
  }
}
