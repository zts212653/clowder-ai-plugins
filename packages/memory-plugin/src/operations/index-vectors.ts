import { memoryIndexVectorsCommit, memoryIndexVectorsFinish, memoryIndexVectorsMaintain, memoryIndexVectorsPrepare } from '@clowder-ai/plugin-memory-contract/maintenance';
import {
  deleteStillOrphanedVectors,
  generationInvalidationState,
  initializeShadowVectorGeneration,
  prepareVectorGeneration,
  reconcileGenerationInvalidations,
  writeVectorModelMetadata,
} from '@clowder-ai/plugin-memory-contract/vector-generation-maintenance';
import { repackPassageVectors } from '@clowder-ai/plugin-memory-contract/repack-vectors';
import { commitVectorSource, prepareDocumentVectorProjection, upsertVectorProjection } from '@clowder-ai/plugin-memory-contract/vector-source';
import { vectorGenerationTables } from '@clowder-ai/plugin-memory-contract/vector-source-invalidation';
import type { MemoryHostPorts } from '../host-port.js';
import { loadMemoryVectorExtension, type openMemoryStorage } from '../open-memory-storage.js';

export async function dispatchIndexVectorsCommit(
  storage: Awaited<ReturnType<typeof openMemoryStorage>>,
  source: MemoryHostPorts['memorySource'],
  owner: string,
  value: unknown,
) {
  const request = (value as { operation?: unknown }).operation;
  const { userId, viewer } = await source.caller();
  if (viewer.type !== 'user' || userId !== owner) throw new Error('vector_index_owner_required');
  const { db } = storage;
  if (request === 'index.vectors.maintain') {
    const { input } = memoryIndexVectorsMaintain.parse(value);
    return storage.runWrite(async () => {
      await source.assertCurrent();
      if (!loadMemoryVectorExtension(db)) throw new Error('native_vector_writer_unavailable');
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
    });
  }
  if (request === 'index.vectors.finish') {
    const { input: { fingerprint, epoch } } = memoryIndexVectorsFinish.parse(value);
    return storage.runWrite(async () => {
      await source.assertCurrent();
      return db.transaction(() => {
        const table = vectorGenerationTables('g1').metadata;
        const values = Object.fromEntries(db.prepare<[], {key:string;value:string}>(
          `SELECT key,value FROM ${table} WHERE key IN ('vector_invalidation_epoch','vector_invalidation_quarantined')`,
        ).all().map(({key,value})=>[key,value]));
        if ((values.vector_invalidation_epoch ?? '0') !== epoch || values.vector_invalidation_quarantined === '1') return false;
        return db.prepare("UPDATE vector_generations SET state='ready' WHERE id='g1' AND fingerprint=?").run(fingerprint).changes > 0;
      })();
    });
  }
  if (request === 'index.vectors.prepare') {
    const { input: { model, pending, force } } = memoryIndexVectorsPrepare.parse(value);
    return storage.runWrite(async () => {
      await source.assertCurrent();
      if (!loadMemoryVectorExtension(db)) throw new Error('native_vector_writer_unavailable');
      return db.transaction(() => {
        const tables = vectorGenerationTables(model.generationId);
        if (tables.generationId==='g1') {
          const existing = db.prepare<[], {fingerprint:string}>("SELECT fingerprint FROM vector_generations WHERE id='g1'").get();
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
    });
  }
  const { input: { model, vectors } } = memoryIndexVectorsCommit.parse(value);
  const tables = vectorGenerationTables(model.generationId);
  return storage.runWrite(async () => {
    await source.assertCurrent();
    if (!loadMemoryVectorExtension(db)) throw new Error('native_vector_writer_unavailable');
    return db.transaction(() => {
      const metadata = Object.fromEntries(db.prepare<[], { key: string; value: string }>(
        `SELECT key,value FROM ${tables.metadata} WHERE key IN ('embedding_model_id','embedding_model_rev','embedding_dim')`,
      ).all().map(({key,value}) => [key,value]));
      if (metadata.embedding_model_id !== model.modelId || metadata.embedding_model_rev !== model.modelRev
          || metadata.embedding_dim !== String(model.dim)) return vectors.map(() => false);
      return vectors.map(({ vector, ...stamp }) => commitVectorSource(db, {
        tables,
        upsert: (key, encoded) => upsertVectorProjection(db, tables, stamp.kind, key, encoded),
      }, stamp, Float32Array.from(vector), model));
    })();
  });
}
