import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ThreadKvOperations, type MemoryThreadKvPort } from '@clowder-ai/plugin-memory-contract/thread-kv';
import type { PluginThreadHost } from '@clowder-ai/plugin-sdk';
import { z } from 'zod';
import type { MemoryHostPorts } from '../host-port.js';
import type { openMemoryStorage } from '../open-memory-storage.js';

export { MAX_KEYS_PER_THREAD, ThreadKvOperations } from '@clowder-ai/plugin-memory-contract/thread-kv';

const legacySnapshot = z.object({
  version: z.literal(1),
  threads: z.array(z.tuple([z.string(), z.array(z.tuple([z.string(), z.string()]))])),
});

type KvStorage = Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'runWrite'>;

export async function createOwnedThreadKv(
  storage: KvStorage,
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  threads: Pick<PluginThreadHost, 'get'>,
  ownerUserId: string | undefined,
  dataPath?: string,
): Promise<ThreadKvOperations> {
  const { db, runWrite } = storage;
  db.exec('CREATE TABLE IF NOT EXISTS memory_thread_kv (thread_ref TEXT NOT NULL, key TEXT NOT NULL, raw TEXT NOT NULL, PRIMARY KEY (thread_ref, key))');
  const get = db.prepare<[string, string], { raw: string }>('SELECT raw FROM memory_thread_kv WHERE thread_ref = ? AND key = ?');
  const list = db.prepare<[string], { key: string; raw: string }>('SELECT key, raw FROM memory_thread_kv WHERE thread_ref = ? ORDER BY rowid');
  const put = db.prepare<[string, string, string]>(
    'INSERT INTO memory_thread_kv (thread_ref, key, raw) VALUES (?, ?, ?) ON CONFLICT (thread_ref, key) DO UPDATE SET raw = excluded.raw',
  );
  const remove = db.prepare<[string, string]>('DELETE FROM memory_thread_kv WHERE thread_ref = ? AND key = ?');

  if (dataPath) {
    db.exec('CREATE TABLE IF NOT EXISTS memory_thread_kv_legacy_import (version INTEGER PRIMARY KEY)');
    if (!db.prepare('SELECT 1 FROM memory_thread_kv_legacy_import WHERE version = 1').get()) {
      const path = join(dataPath, 'legacy-thread-kv.json');
      const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
      });
      if (stat) {
        if (!stat.isFile()) throw new Error('Invalid legacy thread KV snapshot');
        const snapshot = legacySnapshot.parse(JSON.parse(await readFile(path, 'utf8')));
        const insert = db.prepare<[string, string, string]>('INSERT OR IGNORE INTO memory_thread_kv (thread_ref, key, raw) VALUES (?, ?, ?)');
        const commit = db.transaction(() => {
          const receipt = db.prepare('INSERT OR IGNORE INTO memory_thread_kv_legacy_import (version) VALUES (1)').run();
          if (!receipt.changes) return;
          for (const [threadRef, fields] of snapshot.threads) {
            for (const [key, raw] of fields) insert.run(threadRef, key, raw);
          }
        });
        await runWrite(() => commit.immediate());
      }
    }
  }

  async function authorize(threadRef: string): Promise<void> {
    const caller = await source.caller();
    if (
      !caller.userId || caller.threadId !== threadRef ||
      (threadRef === 'default' ? ownerUserId !== caller.userId : (await threads.get(threadRef))?.createdBy !== caller.userId)
    ) {
      throw new Error('memory_thread_access_denied');
    }
    await source.assertCurrent();
  }

  const compareAndSet = db.transaction((threadRef: string, expected: Record<string, string>, mutation: Parameters<MemoryThreadKvPort['compareAndSet']>[2]) => {
    const current = list.all(threadRef);
    if (current.length !== Object.keys(expected).length || current.some(({ key, raw }) => expected[key] !== raw)) return false;
    put.run(threadRef, mutation.set.key, mutation.set.value);
    if (mutation.removeKey !== undefined && mutation.removeKey !== mutation.set.key) remove.run(threadRef, mutation.removeKey);
    return true;
  });

  return new ThreadKvOperations({
    get: async (threadRef, key) => {
      await authorize(threadRef);
      return get.get(threadRef, key)?.raw ?? null;
    },
    list: async (threadRef) => {
      await authorize(threadRef);
      return Object.fromEntries(list.all(threadRef).map(({ key, raw }) => [key, raw]));
    },
    compareAndSet: (threadRef, expected, mutation) => runWrite(async () => {
      await authorize(threadRef);
      return compareAndSet.immediate(threadRef, expected, mutation);
    }),
    delete: (threadRef, key) => runWrite(async () => {
      await authorize(threadRef);
      return remove.run(threadRef, key).changes > 0;
    }),
  });
}
