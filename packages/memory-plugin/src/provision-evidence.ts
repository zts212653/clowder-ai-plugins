import { assertMemoryEvidenceLayout } from '@clowder-ai/plugin-memory-contract/evidence-layout';
import type Database from 'better-sqlite3';
import { EVIDENCE_SCHEMA_V84 } from './evidence-schema-v84.js';

export function isEmptyEvidence(db: Database.Database): boolean {
  return !db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' LIMIT 1").get();
}

export function provisionEvidence(db: Database.Database): void {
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
