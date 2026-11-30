import type { VectorSourceDatabase } from './vector-source.js';

type VectorDatabase = VectorSourceDatabase & { exec(sql: string): unknown };

const EPOCH = 'vector_invalidation_epoch';
const QUARANTINE = 'vector_invalidation_quarantined';

export type VectorGenerationId = 'g0' | 'g1';

/** Physical names are host-owned and never renamed, including on rollback. */
export interface VectorGenerationTables {
  readonly generationId: VectorGenerationId;
  readonly documents: string;
  readonly passages: string;
  readonly metadata: string;
  readonly documentSources: string;
  readonly passageSources: string;
}

const TABLES = Object.freeze(
  Object.fromEntries(
    (['g0', 'g1'] as const).map((generationId) => {
      const suffix = generationId === 'g0' ? '' : '_g1';
      return [
        generationId,
        Object.freeze({
          generationId,
          documents: `evidence_vectors${suffix}`,
          passages: `passage_vectors${suffix}`,
          metadata: `embedding_meta${suffix}`,
          documentSources: `document_vector_sources${suffix}`,
          passageSources: `passage_vector_sources${suffix}`,
        }),
      ];
    }),
  ),
) as Readonly<Record<VectorGenerationId, VectorGenerationTables>>;

export function vectorGenerationTables(id: VectorGenerationId = 'g0'): VectorGenerationTables {
  if (id !== 'g0' && id !== 'g1') throw new Error('Unknown vector generation');
  return TABLES[id];
}

/** Validate deserialized worker handles as well as local callers before SQL. */
export function validateVectorGenerationTables(tables: VectorGenerationTables): VectorGenerationTables {
  const expected = vectorGenerationTables(tables.generationId);
  for (const key of Object.keys(expected) as Array<keyof VectorGenerationTables>) {
    if (tables[key] !== expected[key]) throw new Error('Invalid vector generation table identifier');
  }
  return expected;
}

/** Parent policy affects admission; changing a directory summary does not re-encode its messages. */
export const PASSAGE_PARENT_POLICY_FIELDS = [
  'anchor',
  'kind',
  'status',
  'source_path',
  'pack_id',
  'collection_id',
  'review_status',
  'world_id',
  'scene_id',
  'activation',
  'provenance_tier',
  'provenance_source',
  'generalizable',
] as const;

function readyMarker(tables: VectorGenerationTables, kind: 'documents' | 'passages'): string {
  validateVectorGenerationTables(tables);
  if (kind !== 'documents' && kind !== 'passages') throw new Error('Invalid vector source kind');
  return `cat_cafe_vector_ready_${tables.generationId}_${kind}`;
}

/** Persistent facts use connection-local capability, not mere extension presence. */
export function sourceInvalidationFactSql(input: VectorGenerationTables, kind: 'documents' | 'passages'): string {
  const tables = validateVectorGenerationTables(input);
  const missing = `EXISTS(SELECT 1 FROM sqlite_master WHERE name='${tables[kind]}') AND NOT EXISTS(SELECT 1 FROM pragma_table_info('${readyMarker(tables, kind)}','temp'))`;
  // Retirement is unconditional. A healthy physical delete cannot retract rows
  // already returned by native KNN in a different connection.
  return `INSERT INTO ${tables.metadata}(key,value) VALUES('${EPOCH}','1')
    ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1;
    INSERT INTO ${tables.metadata}(key,value) SELECT '${QUARANTINE}','1' WHERE ${missing}
    ON CONFLICT(key) DO UPDATE SET value='1';`;
}

/** Only this healthy writer receives native triggers. Other writers can still mutate canonical rows. */
export function installGenerationVectorTriggers(
  db: VectorDatabase,
  input: VectorGenerationTables,
  kind: 'documents' | 'passages',
): void {
  const tables = validateVectorGenerationTables(input);
  const marker = readyMarker(tables, kind);
  const table = tables[kind];
  if (!db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').all(table).length) return;
  const source = kind === 'documents' ? 'evidence_docs' : 'evidence_passages';
  const key = kind === 'documents' ? 'anchor' : 'passage_key';
  db.transaction(() => {
    // vec0 plans only `key = value` as a primary-key point lookup; a multi-value IN list or an
    // IN subquery scans every stored vector, once per changed canonical row on the writer thread.
    for (const operation of ['INSERT', 'UPDATE', 'DELETE'] as const) {
      const rows = operation === 'UPDATE' ? ['old', 'new'] : [operation === 'DELETE' ? 'old' : 'new'];
      const deletes = rows
        .map((row) => (kind === 'documents' ? `${row}.anchor` : `json_array(${row}.doc_anchor,${row}.passage_id)`))
        .map((value) => `DELETE FROM ${table} WHERE ${key}=${value};`)
        .join(' ');
      const name = `vector_${tables.generationId}_${kind}_physical_${operation}`;
      db.exec(`DROP TRIGGER IF EXISTS main.${name}`);
      const changed =
        kind === 'passages' && operation === 'UPDATE'
          ? 'WHEN old.doc_anchor IS NOT new.doc_anchor OR old.passage_id IS NOT new.passage_id OR old.content IS NOT new.content'
          : '';
      db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS ${name} AFTER ${operation} ON main.${source} ${changed}
        BEGIN ${deletes} END`);
    }
    if (kind === 'passages') {
      // A parent change names a set of passages. Each key passes through a connection-local queue
      // whose own trigger deletes it by point lookup; the queue is emptied in the same statement.
      const queue = `vector_${tables.generationId}_parent_invalidation_queue`;
      db.exec(`CREATE TEMP TABLE IF NOT EXISTS ${queue}(passage_key TEXT NOT NULL)`);
      db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS ${queue}_drain AFTER INSERT ON temp.${queue}
        BEGIN DELETE FROM ${table} WHERE passage_key=new.passage_key; END`);
      const changed = PASSAGE_PARENT_POLICY_FIELDS.map((field) => `old.${field} IS NOT new.${field}`).join(' OR ');
      for (const operation of ['DELETE', 'UPDATE'] as const) {
        const predicate = operation === 'UPDATE' ? `WHEN ${changed}` : '';
        const anchors = operation === 'UPDATE' ? 'old.anchor,new.anchor' : 'old.anchor';
        const name = `vector_${tables.generationId}_parent_physical_${operation}`;
        db.exec(`DROP TRIGGER IF EXISTS main.${name}`);
        db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS ${name} AFTER ${operation} ON main.evidence_docs ${predicate}
          BEGIN INSERT INTO ${queue}(passage_key) SELECT json_array(doc_anchor,passage_id) FROM evidence_passages WHERE doc_anchor IN (${anchors}); DELETE FROM ${queue}; END`);
      }
      for (const operation of ['INSERT', 'UPDATE'] as const) {
        const name = `vector_${tables.generationId}_suppression_physical_${operation}`;
        db.exec(`DROP TRIGGER IF EXISTS main.${name}`);
        db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS ${name} AFTER ${operation} ON main.message_recall_index_suppressions
          BEGIN DELETE FROM ${table} WHERE passage_key=json_array(new.doc_anchor,new.passage_id); END`);
      }
    }
    if (kind === 'documents')
      for (const operation of ['INSERT', 'UPDATE'] as const) {
        const name = `vector_${tables.generationId}_document_suppression_physical_${operation}`;
        db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS ${name} AFTER ${operation} ON main.message_recall_index_suppressions
        BEGIN DELETE FROM ${table} WHERE anchor=new.doc_anchor; END`);
      }
    db.exec(`CREATE TEMP TABLE IF NOT EXISTS ${marker}(ready INTEGER NOT NULL)`);
  })();
}


export function ensureGenerationVectorTable(
  db: VectorSourceDatabase & {exec(sql:string):unknown},
  dim: number,
  kind: 'documents' | 'passages',
  tables: VectorGenerationTables,
): boolean {
  try {
    const names = validateVectorGenerationTables(tables);
    if (!Number.isSafeInteger(dim) || dim < 1 || dim > 16384) return false;
    const table = names[kind];
    const column = kind === 'documents' ? 'anchor' : 'passage_key';
    db.exec(
      `CREATE VIRTUAL TABLE IF NOT EXISTS ${table} USING vec0(${column} TEXT PRIMARY KEY, embedding float[${dim}])`,
    );
    if (!generationVectorTableMatches(db, dim, kind, names)) return false;
    db.exec(`CREATE TABLE IF NOT EXISTS ${names.metadata}(key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
    installGenerationVectorTriggers(db, names, kind);
    return true;
  } catch {
    return false;
  }
}

/** Read workers verify existing vec0 declarations without creating anything. */
export function generationVectorTableMatches(
  db: VectorSourceDatabase & {exec(sql:string):unknown},
  dim: number,
  kind: 'documents' | 'passages',
  tables: VectorGenerationTables,
): boolean {
  const names = validateVectorGenerationTables(tables);
  const table = names[kind];
  const column = kind === 'documents' ? 'anchor' : 'passage_key';
  if (!Number.isSafeInteger(dim) || dim < 1 || dim > 16384) return false;
  const schema = db.prepare('SELECT sql FROM sqlite_master WHERE name=?').get(table) as { sql: string } | undefined;
  const shape = new RegExp(
    `^CREATE VIRTUAL TABLE\\s+${table}\\s+USING\\s+vec0\\(\\s*${column} TEXT PRIMARY KEY,\\s*embedding float\\[${dim}\\]\\s*\\)$`,
    'i',
  );
  return Boolean(schema && shape.test(schema.sql));
}
