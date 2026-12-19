import { io, type Socket } from 'socket.io-client';
import { FreezeWatch, waitOutFreezes } from './freeze.js';

/** Upstream socket events the gateway listens to. */
export const UPSTREAM_EVENTS = [
  'agent_message',
  'spawn_started',
  'thread_message_appended',
  'message_lifecycle_updated',
  'messages_delivered',
  'thread_updated',
  'thread_created',
  'proposal_updated',
  'owner_attention_changed',
  'thread_attention_changed',
] as const;

export type UpstreamEventName = (typeof UPSTREAM_EVENTS)[number];

export interface UpstreamSocketOptions {
  readonly baseUrl: string;
  /** Resolves the session cookie, refreshing it first when `fresh` (after a disconnect). */
  readonly cookie: (fresh: boolean) => Promise<string>;
  readonly onEvent: (name: UpstreamEventName, payload: unknown) => void;
  /** First connect, and every reconnect after a drop (events may have been missed). */
  readonly onConnected: (reconnect: boolean) => void;
  /** `frozenMs` when the process had just been frozen (the Mac slept, the loop stalled): see freeze.ts. */
  readonly onDisconnected: (reason: string, frozenMs?: number) => void;
  readonly log: (level: 'info' | 'warn', message: string, fields?: Record<string, unknown>) => void;
}

/** Waits between reconnect tries, each ±20%; a connection must stay up this long before they start over. */
const BACKOFF_STEPS_MS = [1000, 2000, 5000, 10_000, 30_000];
const BACKOFF_JITTER = 0.2;
const STABLE_MS = 60_000;

/**
 * When to try again after the socket dropped or a try failed. A connection that only lived a little
 * (the owner's instance: nine in a row of about 45 s, each dropped by ping timeout) does not start the
 * waits over; one that stayed up STABLE_MS does. The jitter keeps many gateways (or quick drops) apart.
 */
export class ReconnectBackoff {
  #attempt = 0;
  #upSince: number | null = null;

  constructor(
    private readonly now: () => number = Date.now,
    private readonly random: () => number = Math.random,
  ) {}

  /** The socket connected. */
  connected(): void {
    this.#upSince = this.now();
  }

  /** It dropped (or a try failed): how long to wait before the next try. */
  next(): number {
    if (this.#upSince !== null && this.now() - this.#upSince >= STABLE_MS) this.#attempt = 0;
    this.#upSince = null;
    const step = BACKOFF_STEPS_MS[Math.min(this.#attempt, BACKOFF_STEPS_MS.length - 1)]!;
    this.#attempt++;
    return Math.round(step * (1 - BACKOFF_JITTER + 2 * BACKOFF_JITTER * this.random()));
  }
}

/**
 * socket.io identifies the user only from the session cookie, so the cookie goes in extraHeaders.
 * Reconnects are driven here (not by socket.io) so each attempt can refresh the session first:
 * after an API restart the old cookie is unknown and the server would treat us as nobody.
 */
export class UpstreamSocket {
  #socket: Socket | null = null;
  #rooms = new Set<string>();
  #stopped = false;
  readonly #backoff = new ReconnectBackoff();
  readonly #freeze = new FreezeWatch();
  #connectedOnce = false;
  #warnedNoFreezeWait = false;
  #timer: NodeJS.Timeout | null = null;

  constructor(private readonly options: UpstreamSocketOptions) {}

  get connected(): boolean {
    return this.#socket?.connected ?? false;
  }

  start(): void {
    this.#stopped = false;
    this.#freeze.start();
    void this.#connect(false);
  }

  stop(): void {
    this.#stopped = true;
    this.#freeze.stop();
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    const socket = this.#socket;
    this.#socket = null;
    socket?.removeAllListeners();
    socket?.disconnect();
  }

  /** The rooms (`thread:<id>`) the gateway wants; joins and leaves the difference. */
  setRooms(rooms: ReadonlySet<string>): void {
    const socket = this.#socket;
    if (socket?.connected) {
      for (const room of rooms) if (!this.#rooms.has(room)) socket.emit('join_room', room, () => {});
      for (const room of this.#rooms) if (!rooms.has(room)) socket.emit('leave_room', room);
    }
    this.#rooms = new Set(rooms);
  }

  async #connect(fresh: boolean): Promise<void> {
    if (this.#stopped) return;
    let cookie: string;
    try {
      cookie = await this.options.cookie(fresh);
    } catch (error) {
      this.options.log('warn', 'mobile gateway: upstream session unavailable', { error: String(error) });
      this.#schedule();
      return;
    }
    if (this.#stopped) return;
    const socket = io(this.options.baseUrl, {
      transports: ['websocket'],
      reconnection: false,
      forceNew: true,
      extraHeaders: { cookie },
      timeout: 10_000,
    });
    this.#socket = socket;
    const waits = waitOutFreezes(socket.io.engine, this.#freeze, (frozenMs) =>
      this.options.log('info', 'mobile gateway: upstream ping overdue just after a freeze; waiting one more cycle', { frozenMs: Math.round(frozenMs) }),
    );
    if (!waits && !this.#warnedNoFreezeWait) {
      this.#warnedNoFreezeWait = true;
      this.options.log('warn', 'mobile gateway: this socket.io client cannot wait out a sleeping Mac; each wake reconnects and catches up');
    }
    socket.on('connect', () => {
      this.#backoff.connected();
      for (const room of this.#rooms) socket.emit('join_room', room, () => {});
      const reconnect = this.#connectedOnce;
      this.#connectedOnce = true;
      this.options.onConnected(reconnect);
    });
    for (const name of UPSTREAM_EVENTS) {
      socket.on(name, (payload: unknown) => {
        try {
          this.options.onEvent(name, payload);
        } catch (error) {
          this.options.log('warn', 'mobile gateway: upstream event handler failed', { event: name, error: String(error) });
        }
      });
    }
    const lost = (reason: string) => {
      if (this.#socket !== socket) return;
      socket.removeAllListeners();
      socket.disconnect();
      this.#socket = null;
      const frozenMs = this.#freeze.frozenJustNow();
      this.options.onDisconnected(reason, frozenMs === null ? undefined : Math.round(frozenMs));
      this.#schedule();
    };
    socket.on('disconnect', (reason) => lost(String(reason)));
    socket.on('connect_error', (error) => lost(`connect_error: ${error.message}`));
  }

  #schedule(): void {
    if (this.#stopped || this.#timer) return;
    const delay = this.#backoff.next();
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.#connect(true);
    }, delay);
    this.#timer.unref?.();
  }
}
