import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertMemoryEvidenceLayout } from '@clowder-ai/plugin-memory-contract/evidence-layout';
import {
  installGenerationVectorTriggers,
  vectorGenerationTables,
} from '@clowder-ai/plugin-memory-contract/vector-source-invalidation';
import Database from 'better-sqlite3';
import { EventMemoryStore } from './events/EventMemoryStore.js';
import type { MemoryHostPorts } from './host-port.js';

export function loadMemoryVectorExtension(db: Database.Database): boolean {
  if (db.prepare("SELECT 1 FROM pragma_module_list WHERE name='vec0'").get()) return true;
  const platform = process.platform;
  const suffix = platform === 'win32' ? 'dll' : platform === 'darwin' ? 'dylib' : 'so';
  try {
    const target = `${platform}-${process.arch}`;
    db.loadExtension(fileURLToPath(new URL(`./native/${target}/vec0.${suffix}`, import.meta.url)));
    return true;
  } catch {
    return false;
  }
}

export function memorySqliteBinding(): string {
  const binding = `${process.platform}-${process.arch}-abi${process.versions.modules}.node`;
  return fileURLToPath(new URL(`./native/${binding}`, import.meta.url));
}

export async function openMemoryStorage({ memoryDatabase, memoryData, memoryEmbedding }: MemoryHostPorts): Promise<{
  db: Database.Database;
  events: EventMemoryStore;
  runWrite<T>(work: () => T | Promise<T>): Promise<T>;
  close(): Promise<void>;
}> {
  const nativeBinding = memorySqliteBinding();
  const probe = new Database(memoryDatabase.canonicalPath, { readonly: true, fileMustExist: true, nativeBinding });
  try {
    assertMemoryEvidenceLayout(probe, 'plugin');
  } finally {
    probe.close();
  }
  const db = new Database(memoryDatabase.canonicalPath, { fileMustExist: true, nativeBinding });
  const events = new EventMemoryStore(memoryData.eventDbPath, (path) => new Database(path, { nativeBinding }));
  try {
    db.pragma('busy_timeout = 5000');
    db.pragma('foreign_keys = ON');
    if (memoryEmbedding) loadMemoryVectorExtension(db);
    if (memoryData.eventDbPath !== ':memory:') await mkdir(dirname(memoryData.eventDbPath), { recursive: true });
    await events.initialize();
  } catch (error) {
    events.close();
    db.close();
    throw error;
  }

  // The activation owns one evidence write queue. All evidence-backed services
  // take this same connection instead of opening their own copy of the queue.
  // The Host can provision a vector generation after activation. Register
  // physical retirement on this connection before it writes those sources.
  let preparedSchema: unknown;
  const hasSourceFacts = db.prepare("SELECT 1 FROM sqlite_master WHERE name='vector_g0_document_INSERT'");
  const prepareVectorWriter = () => {
    const schema = db.pragma('schema_version', { simple: true });
    if (schema === preparedSchema) return;
    if (hasSourceFacts.get() && loadMemoryVectorExtension(db)) {
      for (const generation of ['g0', 'g1'] as const) {
        const tables = vectorGenerationTables(generation);
        installGenerationVectorTriggers(db, tables, 'documents');
        installGenerationVectorTriggers(db, tables, 'passages');
      }
    }
    preparedSchema = schema;
  };
  let pending = Promise.resolve();
  let shutdown: Promise<void> | undefined;
  return {
    db,
    events,
    runWrite<T>(work: () => T | Promise<T>): Promise<T> {
      if (shutdown) return Promise.reject(new Error('memory_storage_closed'));
      const result = pending.then(() => {
        prepareVectorWriter();
        return work();
      });
      pending = result.then(() => undefined, () => undefined);
      return result;
    },
    close() {
      return (shutdown ??= pending.then(() => {
        events.close();
        db.close();
      }));
    },
  };
}
