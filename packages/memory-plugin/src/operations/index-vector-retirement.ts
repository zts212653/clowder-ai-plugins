import type Database from 'better-sqlite3';
import { loadMemoryVectorExtension } from '../open-memory-storage.js';

export function indexVectorRetirement(db: Database.Database, kind: 'document' | 'passage') {
  const column = kind === 'document' ? 'anchor' : 'passage_key';
  const root = kind === 'document' ? 'evidence_vectors' : 'passage_vectors';
  const schema = db.prepare<[string], { sql: string }>('SELECT sql FROM sqlite_master WHERE name=?');
  const retire = ['', '_g1'].flatMap((suffix) => {
    const vector = root + suffix;
    const proof = kind + '_vector_sources' + suffix;
    const metadata = 'embedding_meta' + suffix;
    const row = schema.get(vector);
    const native = row?.sql && /USING\s+vec0\b/i.test(row.sql);
    const available = !native || loadMemoryVectorExtension(db);
    const deleteVector = row && available ? db.prepare<[string]>(`DELETE FROM ${vector} WHERE ${column}=?`) : undefined;
    const deleteProof = schema.get(proof) && available
      ? db.prepare<[string]>(`DELETE FROM ${proof} WHERE ${column}=?`)
      : undefined;
    if (!row && !deleteProof) return [];
    let advance = true;
    return [(key: string) => {
      deleteVector?.run(key);
      deleteProof?.run(key);
      if (!advance) return;
      advance = false;
      db.exec(`CREATE TABLE IF NOT EXISTS ${metadata}(key TEXT PRIMARY KEY,value TEXT NOT NULL)`);
      db.exec(`INSERT INTO ${metadata}(key,value) VALUES('vector_invalidation_epoch','1')
        ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1`);
      if (!available) {
        // Keep physical-source proofs for recovery and fence any query that sees the stale table.
        db.exec(`INSERT INTO ${metadata}(key,value) VALUES('vector_invalidation_quarantined','1')
          ON CONFLICT(key) DO UPDATE SET value='1'`);
      }
    }];
  });
  return (key: string) => {
    for (const remove of retire) remove(key);
  };
}
