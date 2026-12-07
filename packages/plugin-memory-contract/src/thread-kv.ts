import type {
  KvDeleteInput,
  KvGetInput,
  KvListInput,
  KvPutInput,
  MemoryEntryDto,
} from './index.js';

/** The Host supplies authenticated legacy hash coordinates and exact stored JSON. */
export interface MemoryThreadKvPort {
  /** One raw field, exactly as stored. */
  get(threadRef: string, key: string): Promise<string | null>;
  /** Every raw field of the thread hash: the snapshot a compare-and-set expects. */
  list(threadRef: string): Promise<Record<string, string>>;
  /**
   * Apply `mutation` only when the hash still matches `expected` exactly.
   *
   * This is the Host's atomic executor, not a business rule: it lets the plugin
   * keep the 50-key ceiling and the record shape while a concurrent writer
   * cannot be silently overwritten.
   */
  compareAndSet(
    threadRef: string,
    expected: Record<string, string>,
    mutation: { set: { key: string; value: string }; removeKey?: string },
  ): Promise<boolean>;
  /** Remove one field; true when a field existed. */
  delete(threadRef: string, key: string): Promise<boolean>;
}

/** Maximum keys per thread, unchanged from the live Host store. */
export const MAX_KEYS_PER_THREAD = 50;

/**
 * How many times a write re-reads and retries before reporting contention.
 *
 * A losing compare-and-set is a real outcome of the design, not an error: the
 * Host executes the mutation only against the snapshot the plugin decided on.
 * Contention on one thread's 50-field hash is rare, so a short bounded retry
 * settles it without waiting on the caller.
 */
const MAX_WRITE_ATTEMPTS = 5;

/**
 * Thread KV policy shared by the Host compatibility path and the memory plugin.
 *
 * The Host port supplies authorization and the physical hash coordinates; both
 * owners use the same stored record shape and compare-and-set rules.
 */
export class ThreadKvOperations {
  constructor(
    private readonly port: MemoryThreadKvPort,
    private readonly now: () => number = () => Date.now(),
  ) {}

  async put(input: KvPutInput): Promise<MemoryEntryDto> {
    const entry: MemoryEntryDto = {
      key: input.key,
      value: input.value,
      threadId: input.threadRef,
      updatedBy: input.updatedBy,
      updatedAt: this.now(),
    };
    const json = JSON.stringify(entry);

    for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
      const expected = await this.port.list(input.threadRef);
      // Only a new key evicts, and only at the ceiling — overwriting an existing
      // key never shrinks the thread.
      const evict =
        !Object.hasOwn(expected, input.key) && Object.keys(expected).length >= MAX_KEYS_PER_THREAD
          ? oldestKey(expected)
          : undefined;
      const applied = await this.port.compareAndSet(input.threadRef, expected, {
        set: { key: input.key, value: json },
        ...(evict === undefined ? {} : { removeKey: evict }),
      });
      if (applied) return entry;
    }
    throw new Error('memory_thread_kv_write_contended');
  }

  async get(input: KvGetInput): Promise<MemoryEntryDto | null> {
    return readEntry(await this.port.get(input.threadRef, input.key));
  }

  async list(input: KvListInput): Promise<readonly MemoryEntryDto[]> {
    const all = await this.port.list(input.threadRef);
    return Object.values(all)
      .map(readEntry)
      .filter((entry): entry is MemoryEntryDto => entry !== null)
      .sort((left, right) => left.updatedAt - right.updatedAt);
  }

  delete(input: KvDeleteInput): Promise<boolean> {
    return this.port.delete(input.threadRef, input.key);
  }
}

/** The field with the smallest readable `updatedAt`; unreadable fields never win eviction. */
function oldestKey(all: Readonly<Record<string, string>>): string | undefined {
  let oldest: { key: string; updatedAt: number } | undefined;
  for (const [key, raw] of Object.entries(all)) {
    const entry = readEntry(raw);
    if (entry === null) continue;
    if (oldest === undefined || entry.updatedAt < oldest.updatedAt) oldest = { key, updatedAt: entry.updatedAt };
  }
  return oldest?.key;
}

/** Parse a stored raw field; unusable records are skipped exactly as the legacy store did. */
export function readEntry(raw: string | null | undefined): MemoryEntryDto | null {
  if (raw === null || raw === undefined) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<MemoryEntryDto>;
    if (
      typeof parsed.key !== 'string' ||
      typeof parsed.value !== 'string' ||
      typeof parsed.threadId !== 'string' ||
      typeof parsed.updatedBy !== 'string' ||
      typeof parsed.updatedAt !== 'number'
    )
      return null;
    return {
      key: parsed.key,
      value: parsed.value,
      threadId: parsed.threadId,
      updatedBy: parsed.updatedBy,
      updatedAt: parsed.updatedAt,
    };
  } catch {
    return null;
  }
}
