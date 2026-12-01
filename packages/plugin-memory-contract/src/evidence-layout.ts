interface EvidenceLayoutReader {
  prepare(sql: string): { get(...args: unknown[]): unknown; all(...args: unknown[]): unknown[] };
}

export const MEMORY_EVIDENCE_LAYOUT_VERSION = 84;

const matterColumns = {
  memory_matters: [
    'matter_id', 'owner_user_id', 'title', 'description', 'revision', 'status', 'created_at', 'updated_at',
    'description_author_json', 'description_entry_id', 'access_guards_json',
  ],
  memory_matter_entries: [
    'entry_id', 'matter_id', 'source_key', 'source_json', 'status', 'superseded_by', 'created_at',
    'summary', 'summary_author_json',
  ],
  memory_matter_requests: ['owner_user_id', 'actor_key', 'request_id', 'fingerprint', 'matter_id', 'result_json'],
  memory_matter_forget_fences: ['owner_user_id', 'matter_id', 'forgotten_at'],
};

/** Later schema numbers are compatible only if they still expose the canonical V84 facts. */
export function assertMemoryEvidenceLayout(db: EvidenceLayoutReader, role: 'host' | 'plugin'): void {
  const { version } = db.prepare('SELECT MAX(version) AS version FROM schema_version').get() as {
    version: number | null;
  };
  if (version == null || !Number.isInteger(version) || version < MEMORY_EVIDENCE_LAYOUT_VERSION) {
    throw new Error(`Memory ${role} requires the V84 evidence layout, received schema ${String(version)}`);
  }
  if (version > MEMORY_EVIDENCE_LAYOUT_VERSION &&
    !db.prepare('SELECT 1 FROM schema_version WHERE version = ?').get(MEMORY_EVIDENCE_LAYOUT_VERSION)) {
    throw new Error(`Unsupported legacy evidence schema ${version}: missing the V84 layout marker`);
  }
  if (role === 'host') {
    db.prepare('SELECT anchor, kind, source_path FROM evidence_docs LIMIT 0');
    db.prepare('SELECT id, task_id, subject_key, outcome FROM task_run_ledger LIMIT 0');
    db.prepare('SELECT task_id, total, delivered, failed, skipped FROM task_run_stats LIMIT 0');
  }
  if (version === MEMORY_EVIDENCE_LAYOUT_VERSION) return;

  for (const [table, required] of Object.entries(matterColumns)) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as {
      name: string; notnull: number; dflt_value: string | null;
    }[];
    if (required.some((name) => !columns.some((column) => column.name === name)) ||
      columns.some(({ name, notnull, dflt_value }) => !required.includes(name) && notnull && dflt_value == null)) {
      throw new Error(`Memory ${role} cannot write ${table} in schema ${version}: incompatible matter author/receipt layout`);
    }
  }
  db.prepare('SELECT anchor, source_hash, source_path FROM evidence_docs LIMIT 0');
  if (role === 'plugin') {
    db.prepare('SELECT doc_anchor, passage_id, content FROM evidence_passages LIMIT 0');
    db.prepare('SELECT thread_id, last_summarized_message_id FROM summary_state LIMIT 0');
    db.prepare('SELECT owner_user_id, bound_message_id FROM message_search_answer_publications LIMIT 0');
  }
}
