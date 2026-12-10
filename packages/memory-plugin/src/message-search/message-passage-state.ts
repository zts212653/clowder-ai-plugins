import { threadRecallDocumentGuard } from './thread-recall-read-boundary.js';
import type Database from 'better-sqlite3';
import type { MessagePassageCandidate } from '@clowder-ai/plugin-memory-contract/search';
import type { MessagePassageIndexState } from './passage-types.js';

/** The same derived recall guard used by IndexBuilder, re-read after asynchronous retrieval. */
export function readMessagePassageState(
  db: Database.Database,
  candidate: Pick<MessagePassageCandidate, 'docAnchor' | 'passageId' | 'content'>,
): MessagePassageIndexState {
  const row = db
    .prepare(`SELECT
    EXISTS(SELECT 1 FROM evidence_passages p JOIN evidence_docs d ON d.anchor=p.doc_anchor
      WHERE p.doc_anchor=@anchor AND p.passage_id=@id AND p.content=@content AND d.kind='thread'
        AND NOT EXISTS(SELECT 1 FROM message_recall_index_suppressions s
          WHERE s.doc_anchor=p.doc_anchor AND s.passage_id=p.passage_id)) AS current,
    (EXISTS(SELECT 1 FROM message_recall_index_suppressions WHERE doc_anchor=@anchor)
     OR NOT EXISTS(SELECT 1 FROM evidence_docs d WHERE d.anchor=@anchor${threadRecallDocumentGuard(db, 'd.anchor')})) AS suppressThreadTitle`)
    .get({ anchor: candidate.docAnchor, id: candidate.passageId, content: candidate.content }) as {
    current: number;
    suppressThreadTitle: number;
  };
  return { current: row.current === 1, suppressThreadTitle: row.suppressThreadTitle === 1 };
}
