import { createHash, randomBytes } from 'node:crypto';
import { DEVICE_CACHE_MS, DEVICE_SEEN_WRITE_MS, PAIR_CODE_TTL_MS } from '../constants.js';

/** The part of `host.storage` this module uses. */
export interface KeyValueStorage {
  get(key: string): Promise<{ readonly revision: number; readonly value: unknown } | undefined>;
  compareAndSet(key: string, expectedRevision: number | null, value: unknown): Promise<{ readonly applied: boolean }>;
}

export type DevicePlatform = 'ios' | 'watchos';

export interface DeviceRecord {
  readonly deviceId: string;
  readonly name: string;
  readonly platform: DevicePlatform;
  /** SHA-256 hex of the device key. The key itself is never stored. */
  readonly keyHash: string;
  readonly pairedAt: number;
  readonly lastSeenAt: number | null;
}

interface PairCode {
  readonly hash: string;
  readonly expiresAt: number;
}

export const DEVICES_KEY = 'mobile-gateway.devices.v1';
export const PAIR_CODES_KEY = 'mobile-gateway.pair-codes.v1';
const CAS_ATTEMPTS = 8;
/** How many times a key check re-reads the device list when pairings or revokes keep landing during the read. */
const AUTH_READ_ATTEMPTS = 5;

export const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

function isDevice(value: unknown): value is DeviceRecord {
  const v = value as DeviceRecord | null;
  return !!v && typeof v.deviceId === 'string' && typeof v.keyHash === 'string' && typeof v.name === 'string';
}

function devicesOf(value: unknown): DeviceRecord[] {
  const list = (value as { devices?: unknown } | null)?.devices;
  return Array.isArray(list) ? list.filter(isDevice) : [];
}

function codesOf(value: unknown): PairCode[] {
  const list = (value as { codes?: unknown } | null)?.codes;
  return Array.isArray(list)
    ? list.filter((c): c is PairCode => typeof (c as PairCode)?.hash === 'string' && typeof (c as PairCode)?.expiresAt === 'number')
    : [];
}

export class PairingRejected extends Error {
  constructor(readonly code: 'code_invalid' | 'bad_request', message: string) {
    super(message);
  }
}

export interface DeviceRegistryOptions {
  readonly now?: () => number;
  readonly random?: (bytes: number) => Buffer;
}

export class DeviceRegistry {
  readonly #now: () => number;
  readonly #random: (bytes: number) => Buffer;
  #cache: { at: number; byHash: Map<string, DeviceRecord> } | null = null;
  /** Bumped by every invalidate(); a device-list read only counts if no invalidate() landed while it ran. */
  #generation = 0;
  /** Devices revoked while this gateway runs, checked synchronously right before a stream or focus is admitted. */
  readonly #revoked = new Set<string>();
  readonly #seen = new Map<string, number>();
  readonly #seenWritten = new Map<string, number>();

  constructor(private readonly storage: KeyValueStorage, options: DeviceRegistryOptions = {}) {
    this.#now = options.now ?? Date.now;
    this.#random = options.random ?? randomBytes;
  }

  async #update<T>(key: string, change: (value: unknown) => { value: unknown; result: T }): Promise<T> {
    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
      const current = await this.storage.get(key);
      const { value, result } = change(current?.value ?? null);
      const applied = await this.storage.compareAndSet(key, current?.revision ?? null, value);
      if (applied.applied) return result;
    }
    throw new Error(`storage contention on ${key}`);
  }

  /** A new one-time code; valid for PAIR_CODE_TTL_MS and for one successful pairing. */
  async createPairCode(): Promise<{ code: string; expiresAt: number }> {
    const code = this.#random(16).toString('base64url');
    const now = this.#now();
    const expiresAt = now + PAIR_CODE_TTL_MS;
    await this.#update(PAIR_CODES_KEY, (value) => ({
      value: { codes: [...codesOf(value).filter((c) => c.expiresAt > now), { hash: sha256(code), expiresAt }] },
      result: undefined,
    }));
    return { code, expiresAt };
  }

  async pair(input: { code: string; deviceName: string; platform: DevicePlatform }): Promise<{ device: DeviceRecord; deviceKey: string }> {
    const hash = sha256(input.code);
    const now = this.#now();
    const consumed = await this.#update(PAIR_CODES_KEY, (value) => {
      const codes = codesOf(value).filter((c) => c.expiresAt > now);
      const match = codes.some((c) => c.hash === hash);
      return { value: { codes: codes.filter((c) => c.hash !== hash) }, result: match };
    });
    if (!consumed) throw new PairingRejected('code_invalid', 'The pairing code is unknown, used or expired');
    const deviceKey = `mgk_${this.#random(24).toString('hex')}`;
    const device = await this.#update(DEVICES_KEY, (value) => {
      const devices = devicesOf(value);
      let deviceId: string;
      do deviceId = `dev_${this.#random(4).toString('hex')}`;
      while (devices.some((d) => d.deviceId === deviceId));
      const record: DeviceRecord = {
        deviceId,
        name: input.deviceName,
        platform: input.platform,
        keyHash: sha256(deviceKey),
        pairedAt: now,
        lastSeenAt: now,
      };
      return { value: { devices: [...devices, record] }, result: record };
    });
    this.#revoked.delete(device.deviceId);
    this.invalidate();
    return { device, deviceKey };
  }

  async list(): Promise<DeviceRecord[]> {
    const devices = devicesOf((await this.storage.get(DEVICES_KEY))?.value ?? null);
    return devices.map((d) => ({ ...d, lastSeenAt: Math.max(d.lastSeenAt ?? 0, this.#seen.get(d.deviceId) ?? 0) || null }));
  }

  async revoke(deviceId: string): Promise<boolean> {
    const removed = await this.#update(DEVICES_KEY, (value) => {
      const devices = devicesOf(value);
      return { value: { devices: devices.filter((d) => d.deviceId !== deviceId) }, result: devices.some((d) => d.deviceId === deviceId) };
    });
    this.forget(deviceId);
    return removed;
  }

  /** Forget cached keys so the next request re-reads storage. Any read already in flight is discarded. */
  invalidate(): void {
    this.#generation++;
    this.#cache = null;
  }

  /** A device was revoked (here or by the settings page): refuse it from now on, before any re-read. */
  forget(deviceId: string): void {
    this.#revoked.add(deviceId);
    this.invalidate();
  }

  /** Synchronous last check before admitting a stream or a focus: no await may sit between it and the action. */
  isRevoked(deviceId: string): boolean {
    return this.#revoked.has(deviceId);
  }

  async authenticate(deviceKey: string): Promise<DeviceRecord | null> {
    if (!deviceKey.startsWith('mgk_')) return null;
    const hash = sha256(deviceKey);
    for (let attempt = 0; attempt < AUTH_READ_ATTEMPTS; attempt++) {
      const now = this.#now();
      const cache = this.#cache;
      if (cache && now - cache.at <= DEVICE_CACHE_MS) {
        const device = cache.byHash.get(hash) ?? null;
        if (!device || this.#revoked.has(device.deviceId)) return null;
        this.#touch(device.deviceId, now);
        return device;
      }
      const generation = this.#generation;
      const devices = devicesOf((await this.storage.get(DEVICES_KEY))?.value ?? null);
      // A pairing or revoke landed while this read ran: the list may predate it. Neither cache nor
      // answer from it; read again.
      if (generation !== this.#generation) continue;
      this.#cache = { at: now, byHash: new Map(devices.map((d) => [d.keyHash, d])) };
    }
    throw new Error('the device list kept changing while it was being read');
  }

  #touch(deviceId: string, now: number): void {
    this.#seen.set(deviceId, now);
    if (now - (this.#seenWritten.get(deviceId) ?? 0) < DEVICE_SEEN_WRITE_MS) return;
    this.#seenWritten.set(deviceId, now);
    void this.#update(DEVICES_KEY, (value) => ({
      value: { devices: devicesOf(value).map((d) => (d.deviceId === deviceId ? { ...d, lastSeenAt: now } : d)) },
      result: undefined,
    })).catch(() => {});
  }
}
