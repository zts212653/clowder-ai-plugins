import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MEMORY_EVIDENCE_LAYOUT_VERSION,
  assertMemoryEvidenceLayout,
} from '@clowder-ai/plugin-memory-contract/evidence-layout';
import { quarantineGenerationInvalidations } from '@clowder-ai/plugin-memory-contract/vector-generation-maintenance';
import {
  installGenerationVectorTriggers,
  vectorGenerationTables,
} from '@clowder-ai/plugin-memory-contract/vector-source-invalidation';
import Database from 'better-sqlite3';
import { EVIDENCE_SCHEMA_V84 } from './evidence-schema-v84.js';
import { EventMemoryStore } from './events/EventMemoryStore.js';
import type { MemoryHostPorts } from './host-port.js';
import { migrateLegacyEvidence } from './legacy-evidence-migrations.js';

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

function isEmptyEvidence(db: Database.Database): boolean {
  return !db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' LIMIT 1").get();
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

function provisionEvidence(db: Database.Database): void {
  db.pragma('journal_mode = WAL');
  db.transaction(() => {
    if (isEmptyEvidence(db)) {
      db.exec(EVIDENCE_SCHEMA_V84);
      db.exec('INSERT INTO memory_source_revision (id, revision) VALUES (1, 0)');
      const appliedAt = new Date().toISOString();
      const installVersion = db.prepare('INSERT INTO schema_version (version, applied_at) VALUES (?, ?)');
      // Preserve the historical markers, including the V74 Profile read observation boundary.
      for (let version = 1; version <= 84; version++) {
        if (version <= 52 || version >= 59) installVersion.run(version, appliedAt);
      }
    }
    assertMemoryEvidenceLayout(db, 'plugin');
  }).immediate();
}

export async function openMemoryStorage({ memoryDatabase, memoryData, memoryEmbedding }: MemoryHostPorts): Promise<{
  db: Database.Database;
  events: EventMemoryStore;
  runWrite<T>(work: () => T | Promise<T>): Promise<T>;
  close(): Promise<void>;
}> {
  const nativeBinding = memorySqliteBinding();
  const { canonicalPath, allowProvision } = memoryDatabase;
  const ownsSchema = allowProvision === true;
  let needsProvision = ownsSchema && !existsSync(canonicalPath);
  let maintainLegacyLayout = false;
  if (!needsProvision) {
    const probe = new Database(canonicalPath, { readonly: true, fileMustExist: true, nativeBinding });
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
  if (needsProvision) await mkdir(dirname(canonicalPath), { recursive: true });
  const db = new Database(canonicalPath, { fileMustExist: !needsProvision, nativeBinding });
  const events = new EventMemoryStore(memoryData.eventDbPath, (path) => new Database(path, { nativeBinding }));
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
