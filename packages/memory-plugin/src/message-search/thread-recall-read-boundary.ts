type ReadConnection = { prepare(sql: string): { get(...params: unknown[]): unknown } };

/** Aggregate text can include any legacy passage in its thread, so require the whole anchor to be checked. */
export function threadRecallDocumentGuard(db: ReadConnection, anchor: string) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_thread_recall_scan' AND type='table'").get()) {
    return '';
  }
  return `
    AND (${anchor} NOT GLOB 'thread-?*' OR NOT EXISTS (
      SELECT 1 FROM memory_thread_recall_scan scan
      CROSS JOIN evidence_passages recall_passage
      WHERE scan.id=1 AND scan.complete=0 AND recall_passage.doc_anchor=${anchor}
        AND recall_passage.id<=scan.high_water AND recall_passage.passage_id GLOB 'msg-?*'
        AND (recall_passage.doc_anchor, recall_passage.passage_id) > (scan.checked_anchor, scan.checked_passage)
    ))`;
}
