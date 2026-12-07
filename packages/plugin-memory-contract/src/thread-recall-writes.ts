import type { MemoryIndexThreadRecall } from "./maintenance.js";

interface ThreadRecallDatabase {
	prepare(sql: string): {
		get(...parameters: unknown[]): unknown;
		run(...parameters: unknown[]): { changes: number };
	};
}

/** Call inside the owning writer transaction so the Redis recall fence cannot expose derived text. */
export function writeThreadRecallSuppression(
	db: ThreadRecallDatabase,
	{ kind, threadId, messageId, leaseId }: MemoryIndexThreadRecall["input"],
	retire: (document: string, passage: string) => void,
	mirrorDocAliases: () => void,
): boolean {
	const docAnchor = `thread-${threadId}`;
	const passageId = `msg-${messageId}`;
	switch (kind) {
		case "prepare": {
			const existing = db
				.prepare(`SELECT 1 FROM message_recall_index_suppressions
        WHERE doc_anchor=? AND passage_id=? AND (lease_id=? OR state='committed')`)
				.get(docAnchor, passageId, leaseId);
			if (existing) return false;
			const passage = db
				.prepare(
					`SELECT content, speaker, position, created_at AS createdAt
           FROM evidence_passages
           WHERE doc_anchor = ? AND passage_id = ?`,
				)
				.get(docAnchor, passageId) as
				| {
						content: string;
						speaker: string | null;
						position: number | null;
						createdAt: string;
				  }
				| undefined;
			const doc = db
				.prepare(
					`SELECT title, summary, source_hash AS sourceHash, updated_at AS updatedAt
           FROM evidence_docs WHERE anchor = ?`,
				)
				.get(docAnchor) as
				| {
						title: string;
						summary: string | null;
						sourceHash: string | null;
						updatedAt: string;
				  }
				| undefined;
			db.prepare(
				`INSERT OR IGNORE INTO message_recall_index_snapshots
           (doc_anchor, passage_id, passage_content, passage_speaker, passage_position,
            passage_created_at, doc_title, doc_summary, doc_source_hash, doc_updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			).run(
				docAnchor,
				passageId,
				passage?.content ?? null,
				passage?.speaker ?? null,
				passage?.position ?? null,
				passage?.createdAt ?? null,
				doc?.title ?? null,
				doc?.summary ?? null,
				doc?.sourceHash ?? null,
				doc?.updatedAt ?? null,
			);
			db.prepare(
				`INSERT INTO message_recall_index_suppressions
           (doc_anchor, passage_id, lease_id, state, prepared_at, committed_at)
         VALUES (?, ?, ?, 'prepared', ?, NULL)`,
			).run(docAnchor, passageId, leaseId, new Date().toISOString());
			db.prepare(
				"DELETE FROM evidence_passages WHERE doc_anchor = ? AND passage_id = ?",
			).run(docAnchor, passageId);
			db.prepare(
				`UPDATE evidence_docs
         SET title = ?, summary = '', source_hash = COALESCE(source_hash, '') || ?
         WHERE anchor = ?`,
			).run(
				`Thread ${threadId.slice(0, 12)}`,
				`:recall-suppressed:${messageId}`,
				docAnchor,
			);
			db.prepare(
				"DELETE FROM doc_aliases WHERE doc_anchor = ? AND source = 'doc-title'",
			).run(docAnchor);
			retire(docAnchor, passageId);
			return true;
		}
		case "release": {
			const row = db
				.prepare(
					`SELECT state FROM message_recall_index_suppressions
           WHERE doc_anchor = ? AND passage_id = ? AND lease_id = ?`,
				)
				.get(docAnchor, passageId, leaseId) as
				| { state: "prepared" | "committed" }
				| undefined;
			if (!row || row.state !== "prepared") return false;
			db.prepare(
				`DELETE FROM message_recall_index_suppressions
         WHERE doc_anchor = ? AND passage_id = ? AND lease_id = ? AND state = 'prepared'`,
			).run(docAnchor, passageId, leaseId);
			const remaining = db
				.prepare(
					`SELECT 1 AS present FROM message_recall_index_suppressions
           WHERE doc_anchor = ? AND passage_id = ? LIMIT 1`,
				)
				.get(docAnchor, passageId);
			if (remaining) return false;

			const snapshot = db
				.prepare(
					`SELECT passage_content AS passageContent, passage_speaker AS passageSpeaker,
                  passage_position AS passagePosition, passage_created_at AS passageCreatedAt,
                  doc_title AS docTitle, doc_summary AS docSummary,
                  doc_source_hash AS docSourceHash, doc_updated_at AS docUpdatedAt
           FROM message_recall_index_snapshots
           WHERE doc_anchor = ? AND passage_id = ?`,
				)
				.get(docAnchor, passageId) as
				| {
						passageContent: string | null;
						passageSpeaker: string | null;
						passagePosition: number | null;
						passageCreatedAt: string | null;
						docTitle: string | null;
						docSummary: string | null;
						docSourceHash: string | null;
						docUpdatedAt: string | null;
				  }
				| undefined;
			if (
				snapshot?.passageContent !== null &&
				snapshot?.passageContent !== undefined
			) {
				db.prepare(
					`INSERT INTO evidence_passages
             (doc_anchor, passage_id, content, speaker, position, created_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(doc_anchor, passage_id) DO UPDATE SET
             content = excluded.content,
             speaker = excluded.speaker,
             position = excluded.position,
             created_at = excluded.created_at`,
				).run(
					docAnchor,
					passageId,
					snapshot.passageContent,
					snapshot.passageSpeaker,
					snapshot.passagePosition,
					snapshot.passageCreatedAt,
				);
			}
			const stillSuppressed = db
				.prepare(
					"SELECT 1 FROM message_recall_index_suppressions WHERE doc_anchor=? LIMIT 1",
				)
				.get(docAnchor);
			if (
				!stillSuppressed &&
				snapshot?.docTitle !== null &&
				snapshot?.docTitle !== undefined
			) {
				db.prepare(
					`UPDATE evidence_docs
           SET title = ?, summary = ?, source_hash = ?, updated_at = ?
           WHERE anchor = ?`,
				).run(
					snapshot.docTitle,
					snapshot.docSummary,
					snapshot.docSourceHash,
					snapshot.docUpdatedAt,
					docAnchor,
				);
			}
			db.prepare(
				"DELETE FROM message_recall_index_snapshots WHERE doc_anchor = ? AND passage_id = ?",
			).run(docAnchor, passageId);
			mirrorDocAliases();
			retire(docAnchor, passageId);
			return true;
		}
		case "finalize": {
			const exists = db
				.prepare(
					`SELECT 1 AS present FROM message_recall_index_suppressions
           WHERE doc_anchor = ? AND passage_id = ? AND lease_id = ?`,
				)
				.get(docAnchor, passageId, leaseId);
			if (!exists) return false;
			const now = new Date().toISOString();
			const settled = db
				.prepare(
					`UPDATE message_recall_index_suppressions
         SET state = 'committed', committed_at = COALESCE(committed_at, ?)
         WHERE doc_anchor = ? AND passage_id = ? AND state = 'prepared'`,
				)
				.run(now, docAnchor, passageId);
			if (!settled.changes) return false;
			db.prepare(
				"DELETE FROM message_recall_index_snapshots WHERE doc_anchor = ? AND passage_id = ?",
			).run(docAnchor, passageId);
			db.prepare("DELETE FROM summary_segments WHERE thread_id = ?").run(
				threadId,
			);
			db.prepare(
				`UPDATE evidence_docs
         SET summary = '', source_hash = COALESCE(source_hash, '') || ?
         WHERE anchor = ?`,
			).run(`:recall-committed:${messageId}`, docAnchor);
			db.prepare(
				`UPDATE summary_state SET
           last_summarized_message_id = NULL,
           pending_message_count = 0,
           pending_token_count = 0,
           pending_signal_flags = 0,
           carry_over = 1,
           summary_type = 'concat',
           last_abstractive_at = NULL,
           abstractive_token_count = NULL
         WHERE thread_id = ?`,
			).run(threadId);
			retire(docAnchor, passageId);
			return true;
		}
	}
}
