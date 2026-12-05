import type { MemoryIndexVectorsCommit, MemoryIndexVectorsFinish, MemoryIndexVectorsMaintain, MemoryIndexVectorsPrepare } from './maintenance.js';
import {
  deleteStillOrphanedVectors,
  generationInvalidationState,
  initializeShadowVectorGeneration,
  prepareVectorGeneration,
  reconcileGenerationInvalidations,
  writeVectorModelMetadata,
} from './vector-generation-maintenance.js';
import { repackPassageVectors } from './repack-vectors.js';
import { commitVectorSource, prepareDocumentVectorProjection, upsertVectorProjection, type VectorSourceDatabase } from './vector-source.js';
import { vectorGenerationTables } from './vector-source-invalidation.js';

interface VectorWriteDatabase extends VectorSourceDatabase {
  exec(sql: string): unknown;
  prepare(sql: string): {
    all(...parameters: unknown[]): unknown[];
    get(...parameters: unknown[]): unknown;
    run(...parameters: unknown[]): { changes: number };
  };
  transaction<A extends unknown[], R>(work: (...args: A) => R): ((...args: A) => R) & { immediate(...args: A): R };
}

// The elected owner loads vec0 and serializes calls before entering these transactions.
export function maintainIndexVectors(db: VectorWriteDatabase, input: MemoryIndexVectorsMaintain['input']) {
  if (input.kind === 'initialize-shadow') {
    initializeShadowVectorGeneration(db,input.model);
    return true;
  }
  if (input.kind === 'initialize-active') {
    return db.transaction(() => {
      const tables = prepareVectorGeneration(db,input.model,{
        create: (input.model.generationId ?? 'g0') === 'g0', reconcile:false,
      });
      writeVectorModelMetadata(db,tables,input.model);
      return true;
    })();
  }
  const tables = vectorGenerationTables(input.generationId);
  switch (input.kind) {
    case 'repack':
      repackPassageVectors(db,tables);
      return true;
    case 'reconcile':
      reconcileGenerationInvalidations(db,tables);
      return true;
    case 'prune':
      deleteStillOrphanedVectors(db,tables,input);
      return true;
    case 'finish-shadow':
      return db.transaction(() => {
        const state = generationInvalidationState(db,tables);
        if (state.quarantined || state.epoch!==input.epoch) return false;
        if (!db.prepare("UPDATE vector_generations SET state='ready' WHERE id=? AND fingerprint=?")
          .run(input.generationId,input.fingerprint).changes) return false;
        db.prepare("INSERT OR REPLACE INTO " + tables.metadata + "(key,value) VALUES('last_verified_source_cut_hash',?)")
          .run(input.sourceCutHash);
        return true;
      })();
  }
}

export function finishIndexVectors(db: VectorWriteDatabase, { fingerprint, epoch }: MemoryIndexVectorsFinish['input']) {
  return db.transaction(() => {
    const table = vectorGenerationTables('g1').metadata;
    const values = Object.fromEntries(db.prepare(
      `SELECT key,value FROM ${table} WHERE key IN ('vector_invalidation_epoch','vector_invalidation_quarantined')`,
    ).all().map((row) => { const { key, value } = row as { key: string; value: string }; return [key, value]; }));
    if ((values.vector_invalidation_epoch ?? '0') !== epoch || values.vector_invalidation_quarantined === '1') return false;
    return db.prepare("UPDATE vector_generations SET state='ready' WHERE id='g1' AND fingerprint=?").run(fingerprint).changes > 0;
  })();
}

export function prepareIndexVectors(db: VectorWriteDatabase, { model, pending, force }: MemoryIndexVectorsPrepare['input']) {
  return db.transaction(() => {
    const tables = vectorGenerationTables(model.generationId);
    if (tables.generationId==='g1') {
      const existing = db.prepare("SELECT fingerprint FROM vector_generations WHERE id='g1'").get() as { fingerprint: string } | undefined;
      if (!model.representationFingerprint || (existing && existing.fingerprint !== model.representationFingerprint)) {
        throw new Error('Generation representation changed');
      }
      db.prepare("INSERT INTO vector_generations(id,fingerprint,state) VALUES('g1',?,'building') ON CONFLICT(id) DO NOTHING")
        .run(model.representationFingerprint);
    }
    let invalidated = false;
    const next = prepareDocumentVectorProjection(db,model,new Set(pending),force,()=>{invalidated=true;});
    if (invalidated) db.exec(`INSERT INTO ${tables.metadata}(key,value) VALUES('vector_invalidation_epoch','1')
      ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1`);
    return {pending:next,invalidated};
  })();
}

export function commitIndexVectors(db: VectorWriteDatabase, { model, vectors }: MemoryIndexVectorsCommit['input']) {
  const tables = vectorGenerationTables(model.generationId);
  return db.transaction(() => {
    const metadata = Object.fromEntries(db.prepare(
      `SELECT key,value FROM ${tables.metadata} WHERE key IN ('embedding_model_id','embedding_model_rev','embedding_dim')`,
    ).all().map((row) => { const { key, value } = row as { key: string; value: string }; return [key, value]; }));
    if (metadata.embedding_model_id !== model.modelId || metadata.embedding_model_rev !== model.modelRev
        || metadata.embedding_dim !== String(model.dim)) return vectors.map(() => false);
    return vectors.map(({ vector, ...stamp }) => commitVectorSource(db, {
      tables,
      upsert: (key, encoded) => upsertVectorProjection(db, tables, stamp.kind, key, encoded),
    }, stamp, Float32Array.from(vector), model));
  })();
}
