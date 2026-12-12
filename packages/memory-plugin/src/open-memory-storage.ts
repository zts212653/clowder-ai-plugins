import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname, toNamespacedPath } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertMemoryEvidenceLayout,
  MEMORY_EVIDENCE_LAYOUT_VERSION,
} from '@clowder-ai/plugin-memory-contract/evidence-layout';
import { quarantineGenerationInvalidations } from '@clowder-ai/plugin-memory-contract/vector-generation-maintenance';
import {
  installGenerationVectorTriggers,
  vectorGenerationTables,
} from '@clowder-ai/plugin-memory-contract/vector-source-invalidation';
import Database from 'better-sqlite3';
import { recoverEntityMentionProjections } from './entity/publish-entity-mentions.js';
import { EventMemoryStore } from './events/EventMemoryStore.js';
import type { MemoryHostPorts } from './host-port.js';
import { migrateLegacyEvidence } from './legacy-evidence-migrations.js';
import { installMemorySqlite } from './legacy-sqlite-import.js';
import { isEmptyEvidence, provisionEvidence } from './provision-evidence.js';
import { memorySqliteBinding } from './sqlite-binding-path.js';
import { importPendingRecallActions } from './operations/legacy-recall-actions.js';

export { memorySqliteBinding } from './sqlite-binding-path.js';

/**
 * Windows' `toNamespacedPath(':memory:')` resolves the pseudo-name against the
 * current directory (`\\?\G:\...\:memory:`), so better-sqlite3 tries to open a
 * real file and throws SQLITE_CANTOPEN. Keep the in-memory sentinel verbatim and
 * only add the long-path prefix for genuinely long absolute paths; short paths
 * also keep their plain name (`db.name`) for diagnostics and tests.
 */
export function sqliteOpenPath(path: string): string {
  if (path === ':memory:' || process.platform !== 'win32' || path.length < 240) return path;
  return toNamespacedPath(path);
}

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

function evidenceSchemaVersion(db: Database.Database): number | null {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='schema_version'").get()) return null;
  const version = db.prepare('SELECT MAX(version) FROM schema_version').pluck().get();
  return typeof version === 'number' && Number.isInteger(version) ? version : null;
}

function canUpgradeLegacyEvidence(db: Database.Database, version: number | null): boolean {
  if (version === null || version < 1 || version >= MEMORY_EVIDENCE_LAYOUT_VERSION) return false;
  const columns = new Set(db.prepare("SELECT name FROM pragma_table_info('evidence_docs')").pluck().all());
  return ['anchor', 'kind', 'status', 'title', 'updated_at'].every((column) => columns.has(column));
}

function prepareLegacyVectorConnection(db: Database.Database): void {
  const exists = db.prepare('SELECT 1 FROM sqlite_schema WHERE name=?');
  const generations = (['g0', 'g1'] as const).map((id) => vectorGenerationTables(id));
  if (!generations.some((tables) => exists.get(tables.documents) || exists.get(tables.passages))) return;
  try {
    if (loadMemoryVectorExtension(db)) {
      for (const tables of generations) {
        installGenerationVectorTriggers(db, tables, 'documents');
        installGenerationVectorTriggers(db, tables, 'passages');
      }
      return;
    }
  } catch {
    // Existing physical vectors require quarantine when the extension cannot register their triggers.
  }
  quarantineGenerationInvalidations(db);
}

export async function openMemoryStorage(
  { memoryDatabase, memoryData, memoryEmbedding }: MemoryHostPorts,
  dataPath?: string,
  options?: { reconcileLibraryCatalog?: boolean },
): Promise<{
  db: Database.Database;
  events: EventMemoryStore;
  data: MemoryHostPorts['memoryData'];
  runWrite<T>(work: () => T | Promise<T>): Promise<T>;
  close(): Promise<void>;
}> {
  const nativeBinding = memorySqliteBinding();
  if (memoryDatabase.installPrivateSqlite && !dataPath) throw new Error('Memory requires its installation data path');
  const owned =
    memoryDatabase.installPrivateSqlite && dataPath
      ? await installMemorySqlite(dataPath, memoryDatabase.canonicalPath, memoryData.eventDbPath, memoryData, options)
      : undefined;
  const canonicalPath = owned?.evidence ?? memoryDatabase.canonicalPath;
  const eventDbPath = owned?.events ?? memoryData.eventDbPath;
  const ownsSchema = owned !== undefined || memoryDatabase.allowProvision === true;
  let needsProvision = ownsSchema && !existsSync(canonicalPath);
  let maintainLegacyLayout = false;
  if (!needsProvision) {
    const probe = new Database(sqliteOpenPath(canonicalPath), { readonly: true, fileMustExist: true, nativeBinding });
    try {
      needsProvision = ownsSchema && isEmptyEvidence(probe);
      if (!needsProvision) {
        const version = ownsSchema ? evidenceSchemaVersion(probe) : null;
        const canUpgrade = ownsSchema && canUpgradeLegacyEvidence(probe, version);
        if (!canUpgrade) assertMemoryEvidenceLayout(probe, 'plugin');
        maintainLegacyLayout = canUpgrade || version === MEMORY_EVIDENCE_LAYOUT_VERSION;
      }
    } finally {
      probe.close();
    }
  }
  if (needsProvision && canonicalPath !== ':memory:') await mkdir(dirname(canonicalPath), { recursive: true });
  const db = new Database(sqliteOpenPath(canonicalPath), { fileMustExist: !needsProvision, nativeBinding });
  const events = new EventMemoryStore(eventDbPath, (path) => new Database(sqliteOpenPath(path), { nativeBinding }));
  try {
    db.pragma('busy_timeout = 5000');
    db.pragma('foreign_keys = ON');
    if (needsProvision) provisionEvidence(db);
    if (maintainLegacyLayout) {
      prepareLegacyVectorConnection(db);
      db.transaction(() => {
        migrateLegacyEvidence(db);
        assertMemoryEvidenceLayout(db, 'plugin');
      }).immediate();
      prepareLegacyVectorConnection(db);
    }
    if (memoryEmbedding) loadMemoryVectorExtension(db);
    if (owned && memoryDatabase.legacyPendingActionsPath) {
      await importPendingRecallActions(db, memoryDatabase.legacyPendingActionsPath);
    }
    await recoverEntityMentionProjections(db);
    if (eventDbPath !== ':memory:') await mkdir(dirname(eventDbPath), { recursive: true });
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
    data: owned?.data ?? memoryData,
    runWrite<T>(work: () => T | Promise<T>): Promise<T> {
      if (shutdown) return Promise.reject(new Error('memory_storage_closed'));
      const result = pending.then(() => {
        prepareVectorWriter();
        return work();
      });
      pending = result.then(
        () => undefined,
        () => undefined,
      );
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
