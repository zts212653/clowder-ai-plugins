/**
 * A pin or unpin the host accepted stands for its conversation (GatewayStore.isOnHome answers it) until the
 * store knows that conversation as of after the write on both counts:
 * (a) a labels read that started after the write has succeeded (the ids that count, a new 「首页」 included);
 * (b) the conversation's own data is as of after the write: the write's answer was taken, or a thread read
 *     that started after the answer arrived was taken.
 * Only then does it give way to what the labels and the thread say.
 */
export interface PinState {
  readonly onHome: boolean;
  /** Labels reads started when it was set: one with a higher number that succeeds is after the write. */
  readonly read: number;
  labelsAfter: boolean;
  /** Null once (b) holds; else the thread mark a read must have been sent at (or after) to count. */
  threadFrom: number | null;
}

export class PinStates {
  readonly #states = new Map<string, PinState>();

  /** `changed`: a state was set or dropped, so what home shows may have changed. */
  constructor(private readonly changed: () => void) {}

  get size(): number {
    return this.#states.size;
  }

  get(threadId: string): PinState | undefined {
    return this.#states.get(threadId);
  }

  entries(): IterableIterator<[string, PinState]> {
    return this.#states.entries();
  }

  set(threadId: string, state: { onHome: boolean; read: number; threadFrom: number | null }): void {
    this.#states.set(threadId, { ...state, labelsAfter: false });
    this.changed();
  }

  /** A labels read numbered `number` succeeded. */
  labelsRead(number: number): void {
    for (const state of this.#states.values()) if (state.read < number) state.labelsAfter = true;
    this.#settle();
  }

  /** The store took this conversation from a read sent at `readMark` (undefined: not from a read). */
  threadTaken(threadId: string, readMark: number | undefined): void {
    const state = this.#states.get(threadId);
    if (!state || state.threadFrom === null || readMark === undefined || readMark < state.threadFrom) return;
    state.threadFrom = null;
    this.#settle();
  }

  /** The conversation is gone. */
  drop(threadId: string): void {
    if (this.#states.delete(threadId)) this.changed();
  }

  #settle(): void {
    let dropped = false;
    for (const [threadId, state] of this.#states) {
      if (!state.labelsAfter || state.threadFrom !== null) continue;
      this.#states.delete(threadId);
      dropped = true;
    }
    if (dropped) this.changed();
  }
}
