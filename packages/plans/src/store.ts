import type { StorageHost } from './host.js';
import { DEFAULT_OWNER_ID, PlansError, type Plan, type PlansBook } from './model.js';

const MAX_CAS_ATTEMPTS = 8;
const OWNER_INDEX_KEY = 'plans:owners:v1';

function bookKey(ownerId: string): string {
  const safe = ownerId.trim() || DEFAULT_OWNER_ID;
  return `plans:book:v1:${safe}`;
}

function emptyBook(now: number): PlansBook {
  return { schemaVersion: 1, updatedAt: now, plans: [] };
}

function parseBook(raw: unknown, now: number): PlansBook {
  if (!raw || typeof raw !== 'object') return emptyBook(now);
  const candidate = raw as Partial<PlansBook>;
  if (!Array.isArray(candidate.plans)) return emptyBook(now);
  return {
    schemaVersion: 1,
    updatedAt: typeof candidate.updatedAt === 'number' ? candidate.updatedAt : now,
    plans: candidate.plans as Plan[],
  };
}

function parseOwnerList(raw: unknown): string[] {
  if (!raw || typeof raw !== 'object') return [];
  const candidate = raw as { owners?: unknown };
  if (!Array.isArray(candidate.owners)) return [];
  return candidate.owners.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

export class PlansStore {
  readonly #storage: StorageHost;
  readonly #now: () => number;

  constructor(storage: StorageHost, now: () => number = () => Date.now()) {
    this.#storage = storage;
    this.#now = now;
  }

  async listOwners(): Promise<string[]> {
    const entry = await this.#storage.get(OWNER_INDEX_KEY);
    return parseOwnerList(entry?.value);
  }

  async #registerOwner(ownerId: string): Promise<void> {
    const normalized = ownerId.trim() || DEFAULT_OWNER_ID;
    for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
      const entry = await this.#storage.get(OWNER_INDEX_KEY);
      const owners = parseOwnerList(entry?.value);
      if (owners.includes(normalized)) return;
      const next = { owners: [...owners, normalized], updatedAt: this.#now() };
      const res = await this.#storage.compareAndSet(
        OWNER_INDEX_KEY,
        entry ? entry.revision : null,
        next,
      );
      if (res.applied) return;
    }
  }

  async read(ownerId: string): Promise<PlansBook> {
    const entry = await this.#storage.get(bookKey(ownerId));
    return parseBook(entry?.value, this.#now());
  }

  async mutate<T>(
    ownerId: string,
    updater: (book: PlansBook) => { readonly book: PlansBook; readonly result: T } | Promise<{ readonly book: PlansBook; readonly result: T }>,
  ): Promise<T> {
    const key = bookKey(ownerId);
    for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
      const entry = await this.#storage.get(key);
      const current = parseBook(entry?.value, this.#now());
      const { book: nextBook, result } = await updater(current);
      const stamped: PlansBook = {
        schemaVersion: 1,
        updatedAt: this.#now(),
        plans: nextBook.plans,
      };
      const res = await this.#storage.compareAndSet(key, entry ? entry.revision : null, stamped);
      if (res.applied) {
        await this.#registerOwner(ownerId);
        return result;
      }
    }
    throw new PlansError(409, '规划状态并发更新冲突，请重试');
  }
}
