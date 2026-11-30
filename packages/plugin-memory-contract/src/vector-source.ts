import { createHash } from 'node:crypto';
import type { IndexWriteDatabase } from './index-writes.js';
import type { VectorWriteModel } from './maintenance.js';
import { PASSAGE_PARENT_POLICY_FIELDS, vectorGenerationTables, type VectorGenerationTables } from './vector-source-invalidation.js';

export interface VectorSourceDatabase extends IndexWriteDatabase {
  prepare(sql: string): ReturnType<IndexWriteDatabase['prepare']> & { get(...parameters: unknown[]): unknown };
}

export function parsePassageVectorKey(key: string): { docAnchor: string; passageId: string } {
  const parsed = JSON.parse(key) as unknown;
  if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[0] !== 'string' || typeof parsed[1] !== 'string') {
    throw new Error(`Invalid passage vector key: ${key}`);
  }
  return { docAnchor: parsed[0], passageId: parsed[1] };
}

export interface VectorSourceSnapshot {
  kind: 'documents' | 'passages';
  key: string;
  revisionHash: string;
  sourceHash: string;
  text: string;
}

/** Bind exactly the canonical input read before the encoder await. */
export function captureVectorSource(
  db: VectorSourceDatabase,
  kind: VectorSourceSnapshot['kind'],
  key: string,
): VectorSourceSnapshot | undefined {
  const row =
    kind === 'documents'
      ? (db.prepare('SELECT * FROM evidence_docs WHERE anchor=?').get(key) as Record<string, unknown> | undefined)
      : (() => {
          const { docAnchor, passageId } = parsePassageVectorKey(key);
          return db
            .prepare('SELECT * FROM evidence_passages WHERE doc_anchor=? AND passage_id=?')
            .get(docAnchor, passageId) as Record<string, unknown> | undefined;
        })();
  if (!row) return;
  if (kind === 'passages')
    return capturePassageVectorSource(db, {
      docAnchor: String(row.doc_anchor),
      passageId: String(row.passage_id),
      content: String(row.content),
    });
  return sourceSnapshot(kind, key, row);
}

/** Reuse a passage body already selected by the bounded warmup page. */
export function capturePassageVectorSource(
  db: VectorSourceDatabase,
  row: { docAnchor: string; passageId: string; content: string },
): VectorSourceSnapshot | undefined {
  const parent = db
    .prepare(`SELECT ${PASSAGE_PARENT_POLICY_FIELDS.join(',')} FROM evidence_docs WHERE anchor=?`)
    .get(row.docAnchor) as Record<string, unknown> | undefined;
  if (
    !parent ||
    db
      .prepare('SELECT 1 FROM message_recall_index_suppressions WHERE doc_anchor=? AND passage_id=?')
      .get(row.docAnchor, row.passageId)
  )
    return;
  // Position/speaker/time are canonical publication metadata, not encoder input.
  return sourceSnapshot(
    'passages',
    JSON.stringify([row.docAnchor, row.passageId]),
    { doc_anchor: row.docAnchor, passage_id: row.passageId, content: row.content },
    parent,
  );
}

function sourceSnapshot(
  kind: VectorSourceSnapshot['kind'],
  key: string,
  row: Record<string, unknown>,
  parent?: Record<string, unknown>,
): VectorSourceSnapshot {
  const canonical = {
    row: Object.fromEntries(Object.entries(row).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    ...(parent ? { parent } : {}),
  };
  return {
    kind,
    key,
    revisionHash: createHash('sha256').update(JSON.stringify(canonical)).digest('hex'),
    sourceHash: typeof row.source_hash === 'string' ? row.source_hash : '',
    text: kind === 'documents' ? `${row.title} ${row.summary ?? ''}` : String(row.content),
  };
}

/** Caller holds the original writer queue; vector+proof commit in one short transaction. */
export function commitVectorSource(
  db: VectorSourceDatabase,
  vectorStore: { tables: VectorGenerationTables; upsert(key: string, value: Float32Array): void },
  snapshot: Pick<VectorSourceSnapshot, 'kind' | 'key' | 'revisionHash' | 'sourceHash'>,
  vector: Float32Array,
  model: VectorWriteModel,
): boolean {
  return db.transaction(() => {
    const live = captureVectorSource(db, snapshot.kind, snapshot.key);
    if (!live || live.revisionHash !== snapshot.revisionHash) return false;
    const tables = vectorStore.tables;
    if (model.generationId && tables.generationId !== model.generationId) return false;
    if (vector.length !== model.dim || !vector.every(Number.isFinite)) throw new Error('Invalid vector projection');
    if (model.representationFingerprint) {
      const row = db
        .prepare(`SELECT value FROM ${tables.metadata} WHERE key='embedding_representation_fingerprint'`)
        .get() as { value: string } | undefined;
      if (row?.value !== model.representationFingerprint) return false;
      if (model.generationId === 'g1') {
        const registry = db.prepare('SELECT fingerprint FROM vector_generations WHERE id=?').get('g1') as
          | { fingerprint: string }
          | undefined;
        if (registry?.fingerprint !== model.representationFingerprint) return false;
      }
      const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
      if (Math.abs(norm - 1) > 0.001) throw new Error('Invalid vector normalization');
    }
    vectorStore.upsert(snapshot.key, vector);
    if (snapshot.kind === 'documents')
      db.prepare(
        `INSERT OR REPLACE INTO ${tables.documentSources}(anchor,source_hash,revision_hash) VALUES(?,?,?)`,
      ).run(snapshot.key, snapshot.sourceHash, snapshot.revisionHash);
    else
      db.prepare(`INSERT OR REPLACE INTO ${tables.passageSources}(passage_key,revision_hash) VALUES(?,?)`).run(
        snapshot.key,
        snapshot.revisionHash,
      );
    return true;
  })();
}


/** vec0 supports native UPDATE, but not ON CONFLICT. Keep existing slots. */
export function upsertVectorProjection(
  db: VectorSourceDatabase,
  tables: VectorGenerationTables,
  kind: VectorSourceSnapshot['kind'],
  key: string,
  vector: Float32Array,
): void {
  const table = tables[kind];
  const column = kind === 'documents' ? 'anchor' : 'passage_key';
  db.transaction(() => {
    const updated = db.prepare(`UPDATE ${table} SET embedding=? WHERE ${column}=?`).run(vector, key) as { changes: number };
    if (!updated.changes) db.prepare(`INSERT INTO ${table} (${column},embedding) VALUES (?,?)`).run(key, vector);
  })();
}


/** Prepare ordinary document catch-up against the existing native generation. */
export function prepareDocumentVectorProjection(
  db: VectorSourceDatabase & { exec(sql: string): unknown },
  model: VectorWriteModel,
  pendingAnchors: ReadonlySet<string>,
  force: boolean,
  invalidate: () => void,
): string[] {
  const tables = vectorGenerationTables(model.generationId);
  const meta = Object.fromEntries((db.prepare(`SELECT key,value FROM ${tables.metadata}`).all() as Array<{key:string; value:string}>).map(({key,value}) => [key,value]));
  const hasVector = (table: string) => Boolean(db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get());
  const passageTableExists = db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(tables.passages);
  const hasVectors = hasVector(tables.documents) || Boolean(passageTableExists && hasVector(tables.passages));
  const id = meta.embedding_model_id;
  const modelChanged = !id ? hasVectors
    : id !== model.modelId || meta.embedding_dim !== String(model.dim) ||
      (model.representationFingerprint !== undefined && meta.embedding_representation_fingerprint !== model.representationFingerprint);
  if (modelChanged && tables.generationId !== 'g0' && (hasVectors || id)) {
    throw new Error('Cannot overwrite another generation representation');
  }
  if (force || modelChanged || id !== model.modelId || meta.embedding_model_rev !== model.modelRev) invalidate();
  if (modelChanged) {
    db.exec(`DELETE FROM ${tables.documents}`);
    if (passageTableExists) db.exec(`DELETE FROM ${tables.passages}`);
    db.exec(`DELETE FROM ${tables.documentSources}; DELETE FROM ${tables.passageSources}`);
    db.exec(`DELETE FROM ${tables.metadata} WHERE key IN ('embedding_model_id','embedding_model_rev','embedding_dim','embedding_representation_fingerprint')`);
  }

  const rows = db.prepare(`SELECT d.anchor,d.source_hash AS sourceHash,s.source_hash AS vectorSourceHash,s.revision_hash AS revisionHash
    FROM evidence_docs d LEFT JOIN ${tables.documentSources} s ON s.anchor=d.anchor ORDER BY d.anchor`).all() as Array<{
      anchor:string; sourceHash:string|null; vectorSourceHash:string|null; revisionHash:string|null;
    }>;
  const vectors = new Set((db.prepare(`SELECT anchor FROM ${tables.documents}`).all() as Array<{anchor:string}>)
    .map(({anchor}) => anchor));
  const stamp = db.prepare(`INSERT OR REPLACE INTO ${tables.documentSources}(anchor,source_hash) VALUES(?,?)`);
  const unstamp = db.prepare(`DELETE FROM ${tables.documentSources} WHERE anchor=?`);
  const remove = db.prepare(`DELETE FROM ${tables.documents} WHERE anchor=?`);
  const pending = rows.flatMap(row => {
    const sourceHash = row.sourceHash ?? '';
    const exists = vectors.has(row.anchor);
    const sourcePending = pendingAnchors.has(row.anchor);
    if (tables.generationId==='g0' && !force && row.vectorSourceHash===null && exists &&
        !sourcePending && row.revisionHash!=='invalidated') {
      row.vectorSourceHash = sourceHash;
      stamp.run(row.anchor,sourceHash);
    }
    const untrusted = sourcePending || row.vectorSourceHash!==sourceHash || row.revisionHash==='invalidated';
    if (untrusted && exists) {
      invalidate();
      remove.run(row.anchor);
    }
    if (untrusted && row.vectorSourceHash!==null) unstamp.run(row.anchor);
    return force || untrusted || !exists ? [row.anchor] : [];
  });
  const put = db.prepare(`INSERT OR REPLACE INTO ${tables.metadata}(key,value) VALUES(?,?)`);
  put.run('embedding_model_id',model.modelId);
  put.run('embedding_model_rev',model.modelRev);
  put.run('embedding_dim',String(model.dim));
  if (model.representationFingerprint) put.run('embedding_representation_fingerprint',model.representationFingerprint);
  return pending;
}
