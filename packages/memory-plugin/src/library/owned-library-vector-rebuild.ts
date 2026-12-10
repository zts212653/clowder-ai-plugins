import { vectorWriteModel } from '@clowder-ai/plugin-memory-contract/maintenance';
import {
  canInitializeVectorIdentity,
  initializeShadowVectorGeneration,
  reconcileGenerationInvalidations,
} from '@clowder-ai/plugin-memory-contract/vector-generation-maintenance';
import { capturePassageVectorSource, captureVectorSource } from '@clowder-ai/plugin-memory-contract/vector-source';
import { vectorGenerationTables } from '@clowder-ai/plugin-memory-contract/vector-source-invalidation';
import { commitIndexVectors } from '@clowder-ai/plugin-memory-contract/vector-writes';
import type { ModulePluginHostShape, PluginScheduledActionContext } from '@clowder-ai/plugin-sdk';
import Database from 'better-sqlite3';
import { z } from 'zod';
import { loadMemoryVectorExtension, type openMemoryStorage } from '../open-memory-storage.js';
import { memorySqliteBinding } from '../sqlite-binding-path.js';
import type { OwnedLibraryCatalog } from './owned-library-catalog.js';
import { libraryVectorRequestKey } from './rebuild-owned-collection-index.js';

export const libraryVectorSchedule = 'library-vectors';
export const libraryProjectVectorRequestKey = 'library_project_vector_rebuild_revision';
const scheduleInput = z.object({}).strict();
const occurrenceBudget = 32;

export function createLibraryVectorBackfill(
  storage: Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'runWrite'>,
  catalog: Pick<OwnedLibraryCatalog, 'vectorRebuildMounts' | 'finishVectorRebuild'>,
  encoder: NonNullable<ModulePluginHostShape['documentEncoder']>,
) {
  async function processCollection(collectionId: string, sqlitePath: string | undefined, signal: AbortSignal) {
    const db = sqlitePath
      ? new Database(sqlitePath, { fileMustExist: true, nativeBinding: memorySqliteBinding() })
      : storage.db;
    const requestKey = sqlitePath ? libraryVectorRequestKey : libraryProjectVectorRequestKey;
    try {
      const request = db.prepare<[string], string>('SELECT value FROM embedding_meta WHERE key=?').pluck();
      const revision = request.get(requestKey);
      if (!revision || !loadMemoryVectorExtension(db)) return false;
      const writable = () =>
        request.get(requestKey) === revision &&
        (!sqlitePath ||
          catalog
            .vectorRebuildMounts()
            .some((item) => item.sqlitePath === sqlitePath && item.manifest.id === collectionId));
      const prefix = collectionId + ':';
      const params = sqlitePath ? [prefix, prefix] : [];
      const documentWhere = sqlitePath ? ' WHERE substr(anchor,1,length(?))=?' : '';
      const passageWhere = sqlitePath ? ' WHERE substr(doc_anchor,1,length(?))=?' : '';
      const anchors = db
        .prepare<string[], string>('SELECT anchor FROM evidence_docs' + documentWhere + ' ORDER BY anchor')
        .pluck();
      const documents = () => anchors.all(...params);
      const firstAnchor = documents()[0];
      const first = firstAnchor && captureVectorSource(db, 'documents', firstAnchor);
      if (!first) {
        return storage.runWrite(() => {
          signal.throwIfAborted();
          return writable() && db.prepare('DELETE FROM embedding_meta WHERE key=?').run(requestKey).changes > 0;
        });
      }
      signal.throwIfAborted();
      const initial = await encoder.encode({ text: first.text });
      if (!initial) return false;
      const { model: sourceModel, bindingId } = initial;
      const model = vectorWriteModel.parse(sourceModel);
      const tables = vectorGenerationTables(model.generationId);
      const write = <T>(apply: () => T) =>
        storage.runWrite(async () => {
          signal.throwIfAborted();
          if (!(await encoder.isCurrent({ bindingId }))) return undefined;
          signal.throwIfAborted();
          return writable() ? apply() : undefined;
        });
      const ready = await write(() =>
        db
          .transaction(() => {
            const metadata = db.prepare('SELECT name FROM sqlite_schema WHERE name=?').get(tables.metadata);
            const oldRevision = metadata
              ? db
                  .prepare<[], string>('SELECT value FROM ' + tables.metadata + " WHERE key='embedding_model_rev'")
                  .pluck()
                  .get()
              : undefined;
            if (tables.generationId === 'g0' && !canInitializeVectorIdentity(db, model)) {
              // Only the private derived G0 projection is replaced. Keep the pending revision and other metadata.
              db.exec('DROP TABLE IF EXISTS evidence_vectors; DROP TABLE IF EXISTS passage_vectors');
              db.exec('DELETE FROM document_vector_sources; DELETE FROM passage_vector_sources');
              db.exec(
                "DELETE FROM embedding_meta WHERE key IN ('embedding_model_id','embedding_model_rev','embedding_dim','embedding_representation_fingerprint')",
              );
              db.exec(
                "INSERT INTO embedding_meta(key,value) VALUES('vector_invalidation_epoch','1') ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1",
              );
              db.exec("DELETE FROM vector_generations WHERE id='g0'");
            }
            initializeShadowVectorGeneration(db, model);
            reconcileGenerationInvalidations(db, tables);
            if (oldRevision !== undefined && oldRevision !== model.modelRev) {
              db.exec('DELETE FROM ' + tables.documents + '; DELETE FROM ' + tables.documentSources);
              db.exec('DELETE FROM ' + tables.passages + '; DELETE FROM ' + tables.passageSources);
            }
            return true;
          })
          .immediate(),
      );
      if (!ready) return false;

      const covered = (sources: string, vectors: string, field: 'anchor' | 'passage_key') =>
        db.prepare<[string, string], number>(
          'SELECT 1 FROM ' +
            sources +
            ' AS s WHERE s.' +
            field +
            '=? AND s.revision_hash=? AND EXISTS (' +
            'SELECT 1 FROM ' +
            vectors +
            ' AS v WHERE v.' +
            field +
            '=s.' +
            field +
            ')',
        );
      const coveredDocument = covered(tables.documentSources, tables.documents, 'anchor');
      const coveredPassage = covered(tables.passageSources, tables.passages, 'passage_key');
      const passages = db.prepare<string[], { docAnchor: string; passageId: string; content: string }>(
        'SELECT doc_anchor AS docAnchor, passage_id AS passageId, content FROM evidence_passages' +
          passageWhere +
          ' ORDER BY doc_anchor,passage_id',
      );
      const pending = () => [
        ...documents().flatMap((anchor) => {
          const source = captureVectorSource(db, 'documents', anchor);
          return source && !coveredDocument.get(source.key, source.revisionHash) ? [source] : [];
        }),
        ...passages.all(...params).flatMap((row) => {
          const source = capturePassageVectorSource(db, row);
          return source && !coveredPassage.get(source.key, source.revisionHash) ? [source] : [];
        }),
      ];
      for (const source of pending().slice(0, occurrenceBudget)) {
        signal.throwIfAborted();
        const encoding =
          source.key === first.key && source.revisionHash === first.revisionHash
            ? initial
            : await encoder.encode({ text: source.text });
        if (!encoding || encoding.bindingId !== bindingId) return false;
        const { text: _sourceText, ...stamp } = source;
        const persisted = await write(
          () => commitIndexVectors(db, { model, vectors: [{ ...stamp, vector: [...encoding.vector] }] })[0],
        );
        if (!persisted) return false;
      }

      return (
        (await write(() => {
          if (pending().length) return false;
          db.prepare("UPDATE vector_generations SET state='ready' WHERE id=?").run(tables.generationId);
          if (sqlitePath && !catalog.finishVectorRebuild(collectionId, sqlitePath)) return false;
          db.prepare('DELETE FROM embedding_meta WHERE key=?').run(requestKey);
          return true;
        })) ?? false
      );
    } finally {
      if (sqlitePath) db.close();
    }
  }

  let projectWarmupActive = false;
  const run = async (input: unknown, occurrence?: PluginScheduledActionContext) => {
    scheduleInput.parse(input);
    if (occurrence?.schedule.contributionId !== libraryVectorSchedule)
      throw new Error('Library vector rebuild requires its declared schedule');
    const { signal } = occurrence;
    let completed = 0;
    for (const mount of catalog.vectorRebuildMounts()) {
      signal.throwIfAborted();
      if (await processCollection(mount.manifest.id, mount.sqlitePath, signal)) completed++;
    }
    projectWarmupActive = true;
    try {
      if (await processCollection('project:cat-cafe', undefined, signal)) completed++;
      return { completed };
    } finally {
      projectWarmupActive = false;
    }
  };
  return Object.assign(run, { isProjectWarmupActive: () => projectWarmupActive });
}
