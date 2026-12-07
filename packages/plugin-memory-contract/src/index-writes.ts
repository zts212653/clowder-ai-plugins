import type { MemoryIndexDocument, MemoryThreadIndexWrite } from './maintenance.js';

// Node and better-sqlite3 handles both expose this synchronous write surface.
export interface IndexWriteDatabase {
  prepare(sql: string): {
    run(...parameters: unknown[]): unknown;
    all(...parameters: unknown[]): unknown[];
  };
  transaction<Args extends unknown[], Result>(operation: (...parameters: Args) => Result): (...parameters: Args) => Result;
}

const MARKDOWN_DOC_PASSAGE_PREFIX = 'md-';

export interface DocumentPassageSource {
  item: Pick<MemoryIndexDocument, 'anchor' | 'sourcePath' | 'sourceHash' | 'updatedAt'>;
  passages: string[];
}

export function writeEvidenceItems(db: IndexWriteDatabase, items: MemoryIndexDocument[]): void {
  // F152 Phase C fix: ON CONFLICT preserves user annotations (generalizable)
  // and first_indexed_at through index rebuilds, instead of DELETE+INSERT.
  const stmt = db.prepare(`
				INSERT INTO evidence_docs
				(anchor, kind, status, title, summary, keywords, source_path, source_hash,
				 superseded_by, materialized_from, updated_at, pack_id, provenance_tier, provenance_source, generalizable,
				 authority, activation, verified_at,
				 source_ids, summary_of_anchor, compression_rationale,
				 contradicts, invalid_at, review_cycle_days,
				 world_id, scene_id, first_indexed_at, drill_down_json)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(anchor) DO UPDATE SET
				 kind = excluded.kind,
				 status = excluded.status,
				 title = excluded.title,
				 summary = CASE WHEN evidence_docs.kind = 'thread' AND EXISTS (
           SELECT 1 FROM thread_curation_state s WHERE 'thread-' || s.thread_id = evidence_docs.anchor
           AND s.summary_revision = evidence_docs.source_hash AND s.directory_line <> ''
         ) THEN evidence_docs.summary ELSE excluded.summary END,
				 keywords = excluded.keywords,
				 source_path = excluded.source_path,
				 source_hash = CASE WHEN evidence_docs.kind = 'thread' AND EXISTS (
           SELECT 1 FROM thread_curation_state s WHERE 'thread-' || s.thread_id = evidence_docs.anchor
           AND s.summary_revision = evidence_docs.source_hash AND s.directory_line <> ''
         ) THEN evidence_docs.source_hash ELSE excluded.source_hash END,
				 superseded_by = excluded.superseded_by,
				 materialized_from = excluded.materialized_from,
				 updated_at = excluded.updated_at,
				 pack_id = excluded.pack_id,
				 provenance_tier = excluded.provenance_tier,
				 provenance_source = excluded.provenance_source,
				 generalizable = COALESCE(excluded.generalizable, evidence_docs.generalizable),
				 authority = excluded.authority,
				 activation = excluded.activation,
				 verified_at = excluded.verified_at,
				 source_ids = excluded.source_ids,
				 summary_of_anchor = excluded.summary_of_anchor,
				 compression_rationale = excluded.compression_rationale,
				 contradicts = excluded.contradicts,
				 invalid_at = excluded.invalid_at,
				 review_cycle_days = excluded.review_cycle_days,
				 world_id = excluded.world_id,
				 scene_id = excluded.scene_id,
				 first_indexed_at = evidence_docs.first_indexed_at,
				 drill_down_json = excluded.drill_down_json
			`);

  const tx = db.transaction((items: MemoryIndexDocument[]) => {
    for (const item of items) {
      stmt.run(
        item.anchor,
        item.kind,
        item.status,
        item.title,
        item.summary ?? null,
        item.keywords ? JSON.stringify(item.keywords) : null,
        item.sourcePath ?? null,
        item.sourceHash ?? null,
        item.supersededBy ?? null,
        item.materializedFrom ?? null,
        item.updatedAt,
        item.packId ?? null,
        item.provenance?.tier ?? null,
        item.provenance?.source ?? null,
        item.generalizable == null ? null : item.generalizable ? 1 : 0,
        item.authority,
        item.activation ?? 'query',
        item.verifiedAt ?? null,
        item.sourceIds ? JSON.stringify(item.sourceIds) : null,
        item.summaryOfAnchor ?? null,
        item.compressionRationale ?? null,
        item.contradicts ? JSON.stringify(item.contradicts) : null,
        item.invalidAt ?? null,
        item.reviewCycleDays ?? null,
        item.worldId ?? null,
        item.sceneId ?? null,
        Date.now(),
        item.drillDown ? JSON.stringify(item.drillDown) : null,
      );
    }
  });

  tx(items);
}

export function replaceDocumentPassages(
  db: IndexWriteDatabase,
  sources: DocumentPassageSource[],
  deleteVector?: (key: string) => void,
): void {
  const existingStmt = db.prepare(
    `SELECT passage_id AS passageId, content, created_at AS createdAt
       FROM evidence_passages
       WHERE doc_anchor = ? AND passage_id LIKE ?`,
  );
  const deleteStmt = db.prepare(
    `DELETE FROM evidence_passages
       WHERE doc_anchor = ? AND passage_id = ?`,
  );
  const insertStmt = db.prepare(`
      INSERT INTO evidence_passages
      (doc_anchor, passage_id, content, speaker, position, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
  const tx = db.transaction((items: DocumentPassageSource[]) => {
    for (const source of items) {
      const passageLike = `${MARKDOWN_DOC_PASSAGE_PREFIX}%`;
      const oldPassages = existingStmt.all(source.item.anchor, passageLike) as Array<{
        passageId: string;
        content: string;
        createdAt: string;
      }>;
      const nextById = new Map<string, string>(
        source.passages.map((content, index) => [`${MARKDOWN_DOC_PASSAGE_PREFIX}${index}`, content]),
      );
      const oldById = new Map(oldPassages.map((passage) => [passage.passageId, passage]));
      for (const old of oldPassages) {
        if (nextById.get(old.passageId) !== old.content) {
          deleteVector?.(JSON.stringify([source.item.anchor, old.passageId]));
        }
      }
      for (const old of oldPassages)
        if (!nextById.has(old.passageId)) deleteStmt.run(source.item.anchor, old.passageId);

      for (const [position, content] of source.passages.entries()) {
        const passageId = `${MARKDOWN_DOC_PASSAGE_PREFIX}${position}`;
        const old = oldById.get(passageId);
        if (old?.content === content) continue;
        if (old) deleteStmt.run(source.item.anchor, passageId);
        insertStmt.run(
          source.item.anchor,
          passageId,
          content,
          null,
          position,
          old?.content === content ? old.createdAt : source.item.updatedAt,
        );
      }
    }
  });

  tx(sources);
}

export function writeThreadPassages(
  db: IndexWriteDatabase,
  { kind, threadId, passages }: Extract<MemoryThreadIndexWrite['input'], { kind: 'messages' | 'transcript' }>,
  retirePassage: (key: string) => void,
): number {
  const anchor = 'thread-' + threadId;
  const previous = db.prepare('SELECT content FROM evidence_passages WHERE doc_anchor=? AND passage_id=?');
  const suppressed = new Set(
    (db.prepare('SELECT passage_id FROM message_recall_index_suppressions WHERE doc_anchor=?').all(anchor) as Array<{ passage_id: string }>).map(({ passage_id }) => passage_id),
  );
  const write = db.prepare(kind === 'transcript'
    ? 'INSERT OR IGNORE INTO evidence_passages (doc_anchor,passage_id,content,speaker,position,created_at) VALUES (?,?,?,?,?,?)'
    : 'INSERT INTO evidence_passages (doc_anchor,passage_id,content,speaker,position,created_at) VALUES (?,?,?,?,?,?) ' +
      'ON CONFLICT(doc_anchor,passage_id) DO UPDATE SET content=excluded.content,speaker=excluded.speaker,' +
      'position=excluded.position,created_at=excluded.created_at WHERE evidence_passages.content IS NOT excluded.content ' +
      'OR evidence_passages.speaker IS NOT excluded.speaker OR evidence_passages.position IS NOT excluded.position ' +
      'OR evidence_passages.created_at IS NOT excluded.created_at');
  let written = 0;
  for (const passage of passages) {
    if (suppressed.has(passage.id)) continue;
    const old = previous.all(anchor, passage.id)[0] as { content: string } | undefined;
    const result = write.run(anchor, passage.id, passage.content, passage.speaker, passage.position, passage.createdAt) as { changes: number };
    written += result.changes;
    if (result.changes && old?.content !== passage.content) retirePassage(JSON.stringify([anchor, passage.id]));
  }
  return written;
}

export function writeThreadSummaryDelta(db: IndexWriteDatabase, threadId: string, tokens: number, signals: number): void {
  db.prepare(
    "INSERT INTO summary_state (thread_id,pending_message_count,pending_token_count,pending_signal_flags,summary_type) " +
      "VALUES (?,1,?,?,'concat') ON CONFLICT(thread_id) DO UPDATE SET " +
      'pending_message_count=pending_message_count+1,pending_token_count=pending_token_count+excluded.pending_token_count,' +
      'pending_signal_flags=pending_signal_flags|excluded.pending_signal_flags,pending_input_revision=pending_input_revision+1',
  ).run(threadId, tokens, signals);
}
