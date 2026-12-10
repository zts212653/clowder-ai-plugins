import { Worker } from 'node:worker_threads';

import { tasteObservatoryDispatchSchema } from '@clowder-ai/plugin-memory-contract/governance';
import type Database from 'better-sqlite3';

import type { MemoryHostPorts } from './host-port.js';
import { TasteMemoryLifecycleStore } from './taste/TasteMemoryLifecycleStore.js';
import { TasteObservatoryReader } from './taste/TasteObservatoryReader.js';
import type { TasteRepository } from './taste/TasteRepository.js';
import { readTastePullRecallRows, type TastePullRecallRow } from './taste/taste-pull-recall-rows.js';

type RecallSource = Required<Pick<MemoryHostPorts['memorySource'], 'resolveRecallInvocation' | 'isRecallThreadOwned'>> &
  Pick<MemoryHostPorts['memorySource'], 'assertCurrent' | 'caller'>;
const OBSERVATION_TTL_MS = 1_000;

export function createTasteObservatory(db: Database.Database, repository: TasteRepository, owner: string, source: RecallSource) {
  const lifecycle = new TasteMemoryLifecycleStore(db);
  const lifetime = new AbortController();
  let read: { expiry: number; pending: Promise<readonly TastePullRecallRow[]> } | undefined;
  const reader = new TasteObservatoryReader(db, repository, owner, source, async () => {
    lifetime.signal.throwIfAborted();
    if (db.memory || !db.name) return readTastePullRecallRows(db);
    if (read && read.expiry > Date.now()) return read.pending;
    const slot = {
      expiry: Infinity,
      pending: readInWorker(db.name, lifetime.signal),
    };
    read = slot;
    try {
      const rows = await slot.pending;
      slot.expiry = Date.now() + OBSERVATION_TTL_MS;
      return rows;
    } catch (error) {
      if (read === slot) read = undefined;
      throw error;
    }
  }, lifecycle);
  async function readSnapshot(options: { includePrivate?: boolean; includeDimensionHints?: boolean }) {
    const snapshot = await reader.read(owner, options);
    await source.assertCurrent();
    lifetime.signal.throwIfAborted();
    return snapshot;
  }

  return {
    read: readSnapshot,
    async close() {
      lifetime.abort();
      await read?.pending.catch(() => undefined);
    },
    async dispatch(value: unknown) {
      const { input } = tasteObservatoryDispatchSchema.parse(value);
      const caller = await source.caller();
      if (caller.userId !== owner || caller.viewer.type !== 'user' || !caller.privateOwnerAccess) {
        return { status: 401, error: 'Owner authentication required' };
      }
      try {
        return await readSnapshot(input);
      } catch {
        return { status: 503, error: 'Taste observatory source unavailable' };
      }
    },
  };
}

async function readInWorker(dbPath: string, signal: AbortSignal): Promise<readonly TastePullRecallRow[]> {
  const worker = new Worker(new URL('./taste-observatory-scan.js', import.meta.url), {
    execArgv: [],
    workerData: { path: dbPath },
  });
  let abort: (() => void) | undefined;
  let exited = false;
  try {
    return await new Promise<readonly TastePullRecallRow[]>((resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      let rows: readonly TastePullRecallRow[] | undefined;
      let failure: Error | undefined;
      worker.once('message', (result: readonly TastePullRecallRow[]) => { rows = result; });
      worker.once('error', (error) => { failure = error; });
      worker.once('exit', (code) => {
        exited = true;
        if (code === 0 && rows !== undefined) resolve(rows);
        else reject(failure ?? new Error(`Taste observation reader exited (${code})`));
      });
    });
  } finally {
    if (abort) signal.removeEventListener('abort', abort);
    if (!exited) await worker.terminate();
  }
}
