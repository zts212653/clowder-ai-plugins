/**
 * The Mac sleeping is not the host going quiet.
 *
 * Node's timers on macOS count the time the Mac slept (libuv reads mach_continuous_time). The upstream
 * socket gives up on the host when no ping came for pingInterval + pingTimeout (45 s); armed before the lid
 * closed, that timer fires the moment the Mac wakes, even for a few seconds of dark wake, though the host
 * slept as long and its own ping is due at once. The owner's instance (12-17): three dark wakes, each a
 * "ping timeout" in the same second, each followed by a reconnect that read about 200 threads again.
 * The host runs in this same process, so a stalled event loop freezes both sides the same way.
 *
 * So a ping timeout right after this process could not run gets one more full cycle; a host that is really
 * gone is still let go one cycle later, and that reconnect catches up as before.
 */

const TICK_MS = 1000;
/** A tick this late means the process could not run (the Mac slept or the loop stalled). */
const FROZEN_GAP_MS = 3000;

/** Ticks once a second; notices the process just came back from not running. */
export class FreezeWatch {
  #timer: NodeJS.Timeout | null = null;
  #last: number;
  #thawedAt: number | null = null;
  #frozenMs = 0;

  constructor(
    private readonly now: () => number = () => performance.now(),
    private readonly tickMs = TICK_MS,
    private readonly gapMs = FROZEN_GAP_MS,
  ) {
    this.#last = this.now();
  }

  start(): void {
    if (this.#timer) return;
    this.#last = this.now();
    this.#timer = setInterval(() => this.tick(), this.tickMs);
    this.#timer.unref?.();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  /** One tick (the interval's; tests call it directly). */
  tick(): void {
    const now = this.now();
    if (now - this.#last > this.gapMs) {
      this.#thawedAt = now;
      this.#frozenMs = now - this.#last;
    }
    this.#last = now;
  }

  /** How long the process could not run, when it is only now running again; else null. */
  frozenJustNow(): number | null {
    const now = this.now();
    if (now - this.#last > this.gapMs) return now - this.#last; // not ticked yet since
    if (this.#thawedAt !== null && now - this.#thawedAt <= this.gapMs) return this.#frozenMs;
    return null;
  }
}

/** The engine.io-client socket (6.6) internals this leans on; checked before use. */
interface EngineInternals {
  _onClose(reason: string, description?: unknown): void;
  _resetPingTimeout(): void;
  _hasPingExpired(): boolean;
  on(event: 'ping', listener: () => void): unknown;
}

/**
 * Lets the engine wait out a freeze: its ping timeout right after one re-arms the timer once instead of
 * closing; the next ping from the host ends the grace. Its other check, on each send, compares the wall clock
 * with the deadline (for timers a browser throttles, not Node's) and would close at once on waking, holding
 * the message back: the timer is the one check here. False when the engine is not the shape expected.
 */
export function waitOutFreezes(engine: unknown, watch: FreezeWatch, onGrace: (frozenMs: number) => void): boolean {
  const e = engine as Partial<EngineInternals> | null | undefined;
  if (!e || typeof e._onClose !== 'function' || typeof e._resetPingTimeout !== 'function' || typeof e._hasPingExpired !== 'function' || typeof e.on !== 'function') return false;
  const engineInternals = e as EngineInternals;
  const close = engineInternals._onClose.bind(engineInternals);
  let graced = false;
  engineInternals.on('ping', () => {
    graced = false;
  });
  engineInternals._hasPingExpired = () => false;
  engineInternals._onClose = (reason, description) => {
    const frozenMs = reason === 'ping timeout' && !graced ? watch.frozenJustNow() : null;
    if (frozenMs !== null) {
      graced = true;
      onGrace(frozenMs);
      engineInternals._resetPingTimeout();
      return;
    }
    close(reason, description);
  };
  return true;
}
