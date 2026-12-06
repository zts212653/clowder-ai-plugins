import { createHash } from 'node:crypto';
import type { VectorWriteModel } from './maintenance.js';
import { parsePassageVectorKey, type VectorSourceDatabase } from './vector-source.js';
import {
  ensureGenerationVectorTable,
  generationVectorTableMatches,
  type VectorGenerationTables,
  validateVectorGenerationTables,
  vectorGenerationTables,
} from './vector-source-invalidation.js';

type VectorDatabase = VectorSourceDatabase & { exec(sql: string): unknown };

/** Legacy identity proves only the model/dimension pair, never a complete G1 recipe. */
export function generationIdentity(model: VectorWriteModel): string {
  if ((model.generationId ?? 'g0') === 'g1') {
    if (!model.representationFingerprint) throw new Error('Missing representation identity');
    return model.representationFingerprint;
  }
  return `legacy:${createHash('sha256')
    .update(JSON.stringify([model.modelId, model.dim]))
    .digest('hex')}`;
}

export function vectorIdentityMatches(db: VectorSourceDatabase, model: VectorWriteModel): boolean {
  const tables = vectorGenerationTables(model.generationId ?? 'g0');
  if (!db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(tables.metadata)) return false;
  const meta = Object.fromEntries(
    (
      db
        .prepare(`SELECT key,value FROM ${tables.metadata}
      WHERE key IN ('embedding_model_id','embedding_dim','embedding_representation_fingerprint')`)
        .all() as Array<{ key: string; value: string }>
    ).map((r) => [r.key, r.value]),
  );
  return (
    meta.embedding_model_id === model.modelId &&
    meta.embedding_dim === String(model.dim) &&
    (!model.representationFingerprint || meta.embedding_representation_fingerprint === model.representationFingerprint)
  );
}

/** Empty, unowned tables are initializable. Existing unknown rows are never adopted as a new model. */
export function canInitializeVectorIdentity(db: VectorSourceDatabase, model: VectorWriteModel): boolean {
  if (vectorIdentityMatches(db, model)) return true;
  const tables = vectorGenerationTables(model.generationId ?? 'g0');
  const exists = db.prepare('SELECT 1 FROM sqlite_master WHERE name=?');
  if (
    exists.get(tables.metadata) &&
    db.prepare(`SELECT 1 FROM ${tables.metadata} WHERE key='embedding_model_id'`).get()
  )
    return false;
  return (['documents', 'passages'] as const).every(
    (kind) => !exists.get(tables[kind]) || !db.prepare(`SELECT 1 FROM ${tables[kind]}_rowids LIMIT 1`).get(),
  );
}

/** G0 retains its existing V48/physical-membership compatibility, explicitly short of full revision proof. */
export function missingVectorSource(kind: 'documents' | 'passages', generation: 'g0' | 'g1'): string {
  if (generation === 'g1') return "v.id IS NULL OR s.revision_hash IS NULL OR s.revision_hash='invalidated'";
  // Source capture and ordinary document preparation persist an absent optional
  // source hash as ''. Compare that same representation: NULL must not make a
  // successfully committed G0 document permanently pending. Revision CAS still
  // distinguishes canonical mutations, including NULL -> ''.
  return `v.id IS NULL OR s.revision_hash='invalidated'${kind === 'documents' ? " OR (s.source_hash IS NOT NULL AND s.source_hash IS NOT COALESCE(d.source_hash,''))" : ''}`;
}

const EPOCH = 'vector_invalidation_epoch';
const QUARANTINE = 'vector_invalidation_quarantined';
/** The epoch at which the last quarantine was lifted. */
const RECOVERED_AT = 'vector_invalidation_recovered_epoch';
export interface GenerationInvalidationState {
  epoch: string;
  quarantined: boolean;
}

export function generationInvalidationState(
  db: VectorDatabase,
  input: VectorGenerationTables,
): GenerationInvalidationState {
  const tables = validateVectorGenerationTables(input);
  const rows = db
    .prepare(`SELECT key,value FROM ${tables.metadata} WHERE key IN (?,?)`)
    .all(EPOCH, QUARANTINE) as Array<{ key: string; value: string }>;
  const values = new Map(rows.map((row) => [row.key, row.value]));
  return { epoch: values.get(EPOCH) ?? '0', quarantined: values.get(QUARANTINE) === '1' };
}

export function generationInvalidationCurrent(
  db: VectorDatabase,
  tables: VectorGenerationTables,
  captured: GenerationInvalidationState,
): boolean {
  if (captured.quarantined) return false;
  try {
    const current = generationInvalidationState(db, tables);
    return !current.quarantined && current.epoch === captured.epoch;
  } catch {
    return false;
  }
}

/**
 * Whether a quarantine was lifted after `captured`. A quarantine and its recovery each advance the
 * epoch, so an epoch that moved is not by itself evidence that only sources were written.
 */
export function quarantineRecoveredSince(
  db: VectorDatabase,
  input: VectorGenerationTables,
  captured: GenerationInvalidationState,
): boolean {
  const tables = validateVectorGenerationTables(input);
  const row = db.prepare(`SELECT value FROM ${tables.metadata} WHERE key=?`).get(RECOVERED_AT) as
    | { value: string }
    | undefined;
  return row !== undefined && Number(row.value) > Number(captured.epoch);
}

function advanceEpoch(db: VectorDatabase, tables: VectorGenerationTables): void {
  db.prepare(
    `INSERT INTO ${tables.metadata}(key,value) VALUES(?,'1') ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1`,
  ).run(EPOCH);
}

export function quarantineGenerationInvalidations(db: VectorDatabase): void {
  const exists = db.prepare('SELECT 1 FROM sqlite_master WHERE name=?');
  db.transaction(() => {
    for (const id of ['g0', 'g1'] as const) {
      const names = vectorGenerationTables(id);
      if (exists.get(names.documents) || exists.get(names.passages)) {
        db.exec(`CREATE TABLE IF NOT EXISTS ${names.metadata}(key TEXT PRIMARY KEY,value TEXT NOT NULL)`);
        advanceEpoch(db, names);
        db.prepare(
          `INSERT INTO ${names.metadata}(key,value) VALUES(?,'1') ON CONFLICT(key) DO UPDATE SET value='1'`,
        ).run(QUARANTINE);
      }
    }
  })();
}

/** Flush only facts recorded while a native backend was unavailable, before publishing it. */
export function reconcileGenerationInvalidations(db: VectorDatabase, input: VectorGenerationTables): void {
  const tables = validateVectorGenerationTables(input);
  db.transaction(() => {
    for (const kind of ['documents', 'passages'] as const) {
      const source = kind === 'documents' ? tables.documentSources : tables.passageSources;
      const key = kind === 'documents' ? 'anchor' : 'passage_key';
      const exists = db.prepare('SELECT 1 FROM sqlite_master WHERE name=?');
      if (!exists.get(source) || !exists.get(tables[kind])) continue;
      db.exec(
        `DELETE FROM ${tables[kind]} WHERE ${key} IN (SELECT ${key} FROM ${source} WHERE revision_hash='invalidated')`,
      );
      db.exec(`DELETE FROM ${source} WHERE revision_hash='invalidated'`);
    }
    if (generationInvalidationState(db, tables).quarantined) {
      advanceEpoch(db, tables);
      db.prepare(`DELETE FROM ${tables.metadata} WHERE key=?`).run(QUARANTINE);
      db.prepare(
        `INSERT INTO ${tables.metadata}(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
      ).run(RECOVERED_AT, generationInvalidationState(db, tables).epoch);
    }
  })();
}

/** Index membership only; final owner/source authority remains in the ordinary reader. */
export const ELIGIBLE_VECTOR_PASSAGE = `EXISTS(SELECT 1 FROM evidence_docs d WHERE d.anchor=p.doc_anchor)
  AND NOT EXISTS(SELECT 1 FROM message_recall_index_suppressions s WHERE s.doc_anchor=p.doc_anchor AND s.passage_id=p.passage_id)`;

/** The original writer rechecks each key: a delayed read must never delete a newly live source. */
export function deleteStillOrphanedVectors(
  db: VectorDatabase,
  tables: VectorGenerationTables,
  pending: { orphanDocuments:string[]; orphanPassages:string[] },
): number {
  tables = validateVectorGenerationTables(tables);
  let cleaned = 0;
  db.transaction(() => {
    for (const key of pending.orphanDocuments) {
      if (db.prepare('SELECT 1 FROM evidence_docs WHERE anchor=?').get(key)) continue;
      db.prepare(`DELETE FROM ${tables.documents} WHERE anchor=?`).run(key);
      db.prepare(`DELETE FROM ${tables.documentSources} WHERE anchor=?`).run(key);
      cleaned++;
    }
    for (const key of pending.orphanPassages) {
      let parsed: ReturnType<typeof parsePassageVectorKey> | undefined;
      try {
        parsed = parsePassageVectorKey(key);
      } catch {
        // Malformed native keys cannot name a canonical passage.
      }
      const eligible =
        parsed &&
        db
          .prepare(`SELECT 1 FROM evidence_passages p
        WHERE p.doc_anchor=? AND p.passage_id=? AND (${ELIGIBLE_VECTOR_PASSAGE})`)
          .get(parsed.docAnchor, parsed.passageId);
      if (eligible) continue;
      db.prepare(`DELETE FROM ${tables.passages} WHERE passage_key=?`).run(key);
      db.prepare(`DELETE FROM ${tables.passageSources} WHERE passage_key=?`).run(key);
      cleaned++;
    }
  })();
  return cleaned;
}

export function prepareVectorGeneration(
  db: VectorDatabase,
  model: VectorWriteModel,
  options: { create?: boolean; passages?: boolean; reconcile?: boolean } = {},
): VectorGenerationTables {
  const tables = vectorGenerationTables(model.generationId ?? 'g0');
  if (tables.generationId !== 'g0' && !model.representationFingerprint)
    throw new Error('Vector generation identity is required');
  const ownedMeta = db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(tables.metadata);
  if (ownedMeta && !canInitializeVectorIdentity(db, model))
    throw new Error('Vector generation identity mismatch or unknown');
  if (ownedMeta && model.representationFingerprint) {
    const hasModel = db.prepare('SELECT 1 FROM ' + tables.metadata + " WHERE key='embedding_model_id'").get();
    if (hasModel && !vectorIdentityMatches(db, model))
      throw new Error('Vector generation identity mismatch');
  }
  for (const kind of ['documents', 'passages'] as const) {
    if (kind === 'passages' && options.passages === false) continue;
    const ready = options.create
      ? ensureGenerationVectorTable(db, model.dim, kind, tables)
      : generationVectorTableMatches(db, model.dim, kind, tables);
    if (!ready) throw new Error('Vector generation table is unavailable or has the wrong dimension');
  }
  if (options.create && options.reconcile !== false) reconcileGenerationInvalidations(db, tables);
  if (!options.create && !vectorIdentityMatches(db, model)) throw new Error('Vector generation identity mismatch');
  return tables;
}

export function initializeShadowVectorGeneration(db: VectorDatabase, model: VectorWriteModel): VectorGenerationTables {
  return db.transaction(() => {
    const generation = model.generationId ?? 'g0';
    const fingerprint = generationIdentity(model);
    const existing = db.prepare('SELECT fingerprint FROM vector_generations WHERE id=?').get(generation) as
      { fingerprint: string } | undefined;
    if (existing && existing.fingerprint !== fingerprint) throw new Error('Cannot reuse a generation with another representation');
    const tables = prepareVectorGeneration(db, model, {create: true, reconcile:false});
    writeVectorModelMetadata(db,tables,model);
    db.prepare("INSERT INTO vector_generations(id,fingerprint,state) VALUES(?,?,'building') ON CONFLICT(id) DO NOTHING")
      .run(generation,fingerprint);
    return tables;
  })();
}

export function writeVectorModelMetadata(db: VectorDatabase, tables: VectorGenerationTables, model: VectorWriteModel): void {
  const put = db.prepare('INSERT OR REPLACE INTO ' + tables.metadata + ' (key,value) VALUES (?,?)');
  put.run('embedding_model_id', model.modelId);
  put.run('embedding_model_rev', model.modelRev);
  put.run('embedding_dim', String(model.dim));
  if (model.representationFingerprint) put.run('embedding_representation_fingerprint',model.representationFingerprint);
}
