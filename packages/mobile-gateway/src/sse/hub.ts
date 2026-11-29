import type { ServerResponse } from 'node:http';
import { SSE_MAX_PENDING_BYTES, SSE_PING_MS, SSE_RING_SIZE } from '../constants.js';

interface Record {
  readonly id: number;
  readonly event: string;
  readonly data: string;
  /** Set for `delta`: only devices focused on this conversation receive it. */
  readonly focus?: string;
}

interface Client {
  readonly deviceId: string;
  readonly res: ServerResponse;
}

export interface SseHubOptions {
  /** First id; seeded from the clock so ids keep increasing across gateway restarts. */
  readonly startId?: number;
  readonly ringSize?: number;
  readonly pingMs?: number;
  /** Unsent bytes one stream may hold before it is dropped. */
  readonly maxPendingBytes?: number;
  /** Which conversation a device has open (POST /v1/focus). */
  readonly focusOf: (deviceId: string) => string | null;
}

function frame(id: number, event: string, data: string): string {
  return `id: ${id}\nevent: ${event}\ndata: ${data}\n\n`;
}

/**
 * One SSE stream per connected device. Every event has an increasing id; a reconnect with
 * `Last-Event-ID` replays what is still in the ring, or gets `reset` when it cannot be resumed.
 */
export class SseHub {
  #nextId: number;
  readonly #ring: Record[] = [];
  readonly #ringSize: number;
  readonly #clients = new Set<Client>();
  readonly #ping: NodeJS.Timeout;
  readonly #focusOf: (deviceId: string) => string | null;
  readonly #maxPendingBytes: number;

  constructor(options: SseHubOptions) {
    this.#nextId = options.startId ?? Date.now() * 1000;
    this.#ringSize = options.ringSize ?? SSE_RING_SIZE;
    this.#focusOf = options.focusOf;
    this.#maxPendingBytes = options.maxPendingBytes ?? SSE_MAX_PENDING_BYTES;
    this.#ping = setInterval(() => this.#broadcastRaw(': ping\n\n'), options.pingMs ?? SSE_PING_MS);
    this.#ping.unref?.();
  }

  get lastId(): number {
    return this.#nextId - 1;
  }

  get clientCount(): number {
    return this.#clients.size;
  }

  publish(event: string, body: unknown, options: { focus?: string } = {}): number {
    const record: Record = { id: this.#nextId++, event, data: JSON.stringify(body), ...(options.focus ? { focus: options.focus } : {}) };
    this.#ring.push(record);
    if (this.#ring.length > this.#ringSize) this.#ring.splice(0, this.#ring.length - this.#ringSize);
    for (const client of this.#clients) this.#deliver(client, record);
    return record.id;
  }

  attach(res: ServerResponse, deviceId: string, lastEventId: string | undefined): void {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write('retry: 3000\n\n');
    const client: Client = { deviceId, res };
    this.#clients.add(client);
    const drop = () => this.#clients.delete(client);
    res.on('close', drop);
    res.on('error', drop);
    if (lastEventId === undefined || lastEventId.trim() === '') return;
    const last = Number(lastEventId);
    const oldest = this.#ring[0]?.id ?? this.#nextId;
    if (!Number.isSafeInteger(last) || last > this.lastId || last < oldest - 1) {
      // Cannot resume: the id predates the ring (or this gateway run), or is not ours.
      this.#write(client, frame(this.lastId, 'reset', '{}'));
      return;
    }
    for (const record of this.#ring) if (record.id > last) this.#deliver(client, record);
  }

  /** Close every stream of a revoked device. */
  closeDevice(deviceId: string): void {
    for (const client of [...this.#clients]) {
      if (client.deviceId !== deviceId) continue;
      this.#clients.delete(client);
      client.res.end();
    }
  }

  close(): void {
    clearInterval(this.#ping);
    for (const client of this.#clients) client.res.end();
    this.#clients.clear();
  }

  #deliver(client: Client, record: Record): void {
    if (record.focus !== undefined && this.#focusOf(client.deviceId) !== record.focus) return;
    this.#write(client, frame(record.id, record.event, record.data));
  }

  #broadcastRaw(text: string): void {
    for (const client of this.#clients) this.#write(client, text);
  }

  #write(client: Client, text: string): void {
    try {
      client.res.write(text);
    } catch {
      this.#clients.delete(client);
      return;
    }
    // A phone whose Wi-Fi stalls keeps the socket open while nothing drains; every later event
    // would pile up in this shared worker. Past the limit, drop the stream: the phone reconnects
    // with Last-Event-ID and resumes from the ring (or gets reset).
    if (client.res.writableLength > this.#maxPendingBytes) {
      this.#clients.delete(client);
      client.res.destroy();
    }
  }
}
