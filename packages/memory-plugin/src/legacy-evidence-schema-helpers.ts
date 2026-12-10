import {
  PASSAGE_PARENT_POLICY_FIELDS,
  sourceInvalidationFactSql,
  vectorGenerationTables,
} from '@clowder-ai/plugin-memory-contract/vector-source-invalidation';

import type Database from 'better-sqlite3';

function keepCanonicalTrigger(db: Database.Database, name: string, statement: string): void {
  const sql = statement.trim().replace(/;$/, '');
  const prior = db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name=?").pluck().get(name);
  // The provisioned snapshot omits the space before a first-line BEGIN newline.
  if (prior === sql || prior === sql.replace(/^(CREATE TRIGGER[^\n]* BEGIN) \n/, '$1\n')) return;
  db.exec(`DROP TRIGGER IF EXISTS ${name};`);
  db.exec(sql);
}

/** Preserve the immutable consumption ledger while admitting the one new source family. */
export function admitThreadOverviewCueFamily(db: Database.Database) {
  const table = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='memory_cue_events'").get() as {
    sql: string;
  };
  const indexes = db
    .prepare(
      "SELECT sql FROM sqlite_master WHERE type IN ('index','trigger') AND tbl_name='memory_cue_events' AND sql IS NOT NULL",
    )
    .all() as Array<{ sql: string }>;
  const ddl = table.sql
    .replace(/CREATE TABLE\s+["`]?memory_cue_events["`]?/i, 'CREATE TABLE memory_cue_events_recall_v6')
    .replace("'cat_owned_seed'", "'cat_owned_seed', 'thread_overview'");
  db.exec(ddl);
  db.exec('INSERT INTO memory_cue_events_recall_v6 SELECT * FROM memory_cue_events');
  db.exec('DROP TABLE memory_cue_events');
  db.exec('ALTER TABLE memory_cue_events_recall_v6 RENAME TO memory_cue_events');
  for (const index of indexes) db.exec(index.sql);
}

const columns = 'entity_id, doc_anchor, passage_id, surface, surface_norm, source, provenance_json, created_at';
const currentGeneration = `MAX(COALESCE(e.generation, 0), COALESCE(d.generation, 0))`;

/** V52: retain the legacy rows in place; publish derived projections by pointer.
 * No corpus rewrite or destructive data migration. Legacy INSERT OR IGNORE and
 * DELETE statements continue to operate on the current projection via triggers. */
export function migrateEntityMentionProjections(db: Database.Database): void {
  db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS memory_source_revision (id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER NOT NULL);
      INSERT OR IGNORE INTO memory_source_revision(id, revision) VALUES (1, 0);
      CREATE TABLE IF NOT EXISTS entity_mention_pending_docs (doc_anchor TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS entity_mention_generations (
        generation INTEGER PRIMARY KEY AUTOINCREMENT, owner_pid INTEGER NOT NULL,
        phase TEXT NOT NULL CHECK (phase IN ('staging', 'published')), scopes_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS entity_mention_entity_heads (
        entity_id TEXT PRIMARY KEY REFERENCES entity_registry(entity_id) ON DELETE CASCADE,
        generation INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS entity_mention_doc_heads (
        doc_anchor TEXT PRIMARY KEY REFERENCES evidence_docs(anchor) ON DELETE CASCADE,
        generation INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_entity_mention_entity_generation ON entity_mention_entity_heads(generation);
      CREATE INDEX IF NOT EXISTS idx_entity_mention_doc_generation ON entity_mention_doc_heads(generation);
      CREATE TABLE IF NOT EXISTS entity_mention_rows (
        generation INTEGER NOT NULL, entity_id TEXT NOT NULL, doc_anchor TEXT NOT NULL,
        passage_id TEXT NOT NULL DEFAULT '', surface TEXT NOT NULL, surface_norm TEXT NOT NULL,
        source TEXT NOT NULL, provenance_json TEXT NOT NULL, created_at TEXT NOT NULL,
        PRIMARY KEY (generation, entity_id, doc_anchor, passage_id, surface_norm),
        FOREIGN KEY (doc_anchor) REFERENCES evidence_docs(anchor) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_entity_mention_rows_entity ON entity_mention_rows(entity_id, generation);
      CREATE INDEX IF NOT EXISTS idx_entity_mention_rows_doc ON entity_mention_rows(doc_anchor, generation);
    `);
    const canonical = db.prepare("SELECT type FROM sqlite_master WHERE name='entity_mentions'").get() as
      | { type: string }
      | undefined;
    if (canonical?.type === 'table') db.exec('ALTER TABLE entity_mentions RENAME TO entity_mentions_legacy');
    db.exec(`
      CREATE VIEW IF NOT EXISTS entity_mentions AS
        SELECT ${columns
          .split(', ')
          .map((column) => `m.${column}`)
          .join(', ')} FROM entity_mentions_legacy m
        LEFT JOIN entity_mention_entity_heads e ON e.entity_id = m.entity_id
        LEFT JOIN entity_mention_doc_heads d ON d.doc_anchor = m.doc_anchor
        WHERE ${currentGeneration} = 0
        UNION ALL
        SELECT ${columns
          .split(', ')
          .map((column) => `m.${column}`)
          .join(', ')} FROM entity_mention_rows m
        JOIN entity_registry r ON r.entity_id = m.entity_id
        LEFT JOIN entity_mention_entity_heads e ON e.entity_id = m.entity_id
        LEFT JOIN entity_mention_doc_heads d ON d.doc_anchor = m.doc_anchor
        WHERE m.generation = ${currentGeneration};
    `);
    const generationForNew = `(SELECT MAX(COALESCE((SELECT generation FROM entity_mention_entity_heads WHERE entity_id = NEW.entity_id), 0), COALESCE((SELECT generation FROM entity_mention_doc_heads WHERE doc_anchor = NEW.doc_anchor), 0)))`;
    const newValues = columns
      .split(', ')
      .map((column) => `NEW.${column}`)
      .join(', ');
    db.exec(`CREATE TRIGGER IF NOT EXISTS entity_mentions_insert INSTEAD OF INSERT ON entity_mentions BEGIN
      SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM entity_registry WHERE entity_id = NEW.entity_id) THEN RAISE(ABORT, 'FOREIGN KEY constraint failed') END;
      INSERT OR IGNORE INTO entity_mentions_legacy (${columns}) SELECT ${newValues} WHERE ${generationForNew} = 0;
      INSERT OR IGNORE INTO entity_mention_rows (generation, ${columns}) SELECT ${generationForNew}, ${newValues} WHERE ${generationForNew} > 0;
    END`);
    db.exec(`CREATE TRIGGER IF NOT EXISTS entity_mentions_delete INSTEAD OF DELETE ON entity_mentions BEGIN
      DELETE FROM entity_mentions_legacy WHERE entity_id = OLD.entity_id AND doc_anchor = OLD.doc_anchor AND passage_id = OLD.passage_id AND surface_norm = OLD.surface_norm;
      DELETE FROM entity_mention_rows WHERE entity_id = OLD.entity_id AND doc_anchor = OLD.doc_anchor AND passage_id = OLD.passage_id AND surface_norm = OLD.surface_norm
        AND generation = (SELECT MAX(COALESCE((SELECT generation FROM entity_mention_entity_heads WHERE entity_id = OLD.entity_id), 0), COALESCE((SELECT generation FROM entity_mention_doc_heads WHERE doc_anchor = OLD.doc_anchor), 0)));
    END`);
    db.exec(`CREATE TRIGGER IF NOT EXISTS entity_mention_rows_entity_delete AFTER DELETE ON entity_registry
      BEGIN DELETE FROM entity_mention_rows WHERE entity_id = OLD.entity_id; END`);
    for (const table of ['evidence_docs', 'evidence_passages', 'entity_registry', 'entity_aliases']) {
      for (const operation of ['INSERT', 'UPDATE', 'DELETE']) {
        db.exec(`CREATE TRIGGER IF NOT EXISTS memory_revision_${table}_${operation.toLowerCase()} AFTER ${operation} ON ${table}
          BEGIN UPDATE memory_source_revision SET revision = revision + 1 WHERE id = 1; END`);
      }
    }
    for (const table of ['evidence_docs', 'evidence_passages']) {
      const field = table === 'evidence_docs' ? 'anchor' : 'doc_anchor';
      for (const operation of ['INSERT', 'UPDATE', 'DELETE']) {
        const row = operation === 'DELETE' ? 'OLD' : 'NEW';
        db.exec(`CREATE TRIGGER IF NOT EXISTS memory_mention_pending_${table}_${operation.toLowerCase()} AFTER ${operation} ON ${table}
          BEGIN INSERT INTO entity_mention_pending_docs(doc_anchor)
            SELECT ${row}.${field} WHERE EXISTS (SELECT 1 FROM entity_registry LIMIT 1)
              AND NOT EXISTS (SELECT 1 FROM entity_mention_pending_docs WHERE doc_anchor=${row}.${field}); END`);
      }
    }
    db.prepare('INSERT OR IGNORE INTO schema_version (version, applied_at) VALUES (?, ?)').run(
      52,
      new Date().toISOString(),
    );
  })();
}

export function ensureEntityHardForgetProjectionFence(db: Database.Database): void {
  const tables = db
    .prepare(
      `SELECT name FROM sqlite_master
       WHERE type = 'table' AND name IN ('entity_registry', 'entity_memory_forget_tombstones')`,
    )
    .all() as Array<{ name: string }>;
  if (new Set(tables.map((row) => row.name)).size !== 2) return;
  db.transaction(() => {
    for (const table of ['entity_mentions', 'entity_aliases']) {
      const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
      if (exists) {
        db.exec(
          `DELETE FROM ${table}
           WHERE entity_id IN (SELECT entity_id FROM entity_memory_forget_tombstones)`,
        );
      }
    }
    db.exec(`
      DELETE FROM entity_registry
      WHERE entity_id IN (SELECT entity_id FROM entity_memory_forget_tombstones);
    `);
    keepCanonicalTrigger(
      db,
      'entity_registry_forget_no_insert',
      `CREATE TRIGGER entity_registry_forget_no_insert
      BEFORE INSERT ON entity_registry
      WHEN EXISTS (
        SELECT 1 FROM entity_memory_forget_tombstones AS forgotten
        WHERE forgotten.entity_id = NEW.entity_id
      )
      BEGIN
        SELECT RAISE(ABORT, 'owner-forgotten Entity cannot be reinserted');
      END;
    `,
    );
    keepCanonicalTrigger(
      db,
      'entity_registry_forget_no_identity_update',
      `CREATE TRIGGER entity_registry_forget_no_identity_update
      BEFORE UPDATE OF entity_id ON entity_registry
      WHEN EXISTS (
        SELECT 1 FROM entity_memory_forget_tombstones AS forgotten
        WHERE forgotten.entity_id = NEW.entity_id
      )
      BEGIN
        SELECT RAISE(ABORT, 'owner-forgotten Entity cannot be restored');
      END;
    `,
    );
  })();
}

// Scanner paths are docs-relative; lane identities include docs/. Both bind the same anchor.
const ANCHOR = `('doc:' || CASE WHEN life.source_path LIKE 'docs/%'
  THEN substr(life.source_path, 6, length(life.source_path) - 8)
  ELSE substr(life.source_path, 1, length(life.source_path) - 3) END)`;

function blockedDoc(row: string): string {
  return `EXISTS (SELECT 1 FROM taste_memory_lifecycle AS life
    WHERE (${row}.anchor = ${ANCHOR} OR ${row}.source_path = life.source_path
      OR ${row}.source_path = CASE WHEN life.source_path LIKE 'docs/%'
        THEN substr(life.source_path, 6) ELSE life.source_path END)
    AND (life.status <> 'active' OR (life.projected_revision IS NOT NULL
      AND COALESCE(${row}.source_hash, '') NOT IN (life.projected_revision,
        substr(life.projected_revision, 8), substr(life.projected_revision, 8, 16)))))`;
}

function blockedPassage(row: string): string {
  return `EXISTS (SELECT 1 FROM taste_memory_lifecycle AS life
    WHERE ${row}.doc_anchor = ${ANCHOR} AND (life.status <> 'active'
      OR NOT EXISTS (SELECT 1 FROM evidence_docs AS doc
        WHERE doc.anchor = ${row}.doc_anchor AND NOT (${blockedDoc('doc')}))))`;
}

/** Persistent SQL barriers also apply to old index writers which do not know the lifecycle API. */
export function ensureTasteMemoryProjectionFence(db: Database.Database): void {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'taste_memory_lifecycle'").get()) return;
  const purge = `
    DELETE FROM evidence_passages WHERE ${blockedPassage('evidence_passages')}
      OR doc_anchor IN (SELECT anchor FROM evidence_docs WHERE ${blockedDoc('evidence_docs')});
    DELETE FROM evidence_docs WHERE ${blockedDoc('evidence_docs')};
  `;
  db.transaction(() => {
    db.exec(purge);
    for (const [table, predicate] of [
      ['evidence_docs', blockedDoc('NEW')],
      ['evidence_passages', blockedPassage('NEW')],
    ]) {
      for (const operation of ['INSERT', 'UPDATE']) {
        const name = `taste_${table}_fence_${operation.toLowerCase()}`;
        keepCanonicalTrigger(
          db,
          name,
          `CREATE TRIGGER ${name} BEFORE ${operation} ON ${table}
          WHEN ${predicate} BEGIN SELECT RAISE(IGNORE); END;`,
        );
      }
    }
    for (const operation of ['INSERT', 'UPDATE']) {
      const name = `taste_lifecycle_purge_${operation.toLowerCase()}`;
      keepCanonicalTrigger(
        db,
        name,
        `CREATE TRIGGER ${name} AFTER ${operation} ON taste_memory_lifecycle BEGIN ${purge} END;`,
      );
    }
  })();
}

/** Ordinary proofs also record mutations if a native backend is unavailable. */
export function installVectorSourceBindings(db: Database.Database): void {
  // Reopening must replace older ordinary fact definitions atomically. Native
  // physical triggers remain connection-private and are prepared afterwards.
  db.transaction(() => {
    db.exec(
      "CREATE TABLE IF NOT EXISTS vector_generations(id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('building','ready')))",
    );
    for (const id of ['g0', 'g1'] as const) {
      const tables = vectorGenerationTables(id);
      db.exec(
        `CREATE TABLE IF NOT EXISTS ${tables.documentSources}(anchor TEXT PRIMARY KEY,source_hash TEXT NOT NULL,revision_hash TEXT)`,
      );
      const columns = db.prepare(`PRAGMA table_info(${tables.documentSources})`).all() as Array<{ name: string }>;
      if (!columns.some((col) => col.name === 'revision_hash'))
        db.exec(`ALTER TABLE ${tables.documentSources} ADD COLUMN revision_hash TEXT`);
      db.exec(`CREATE TABLE IF NOT EXISTS ${tables.passageSources}(passage_key TEXT PRIMARY KEY,revision_hash TEXT)`);
      db.exec(`CREATE TABLE IF NOT EXISTS ${tables.metadata}(key TEXT PRIMARY KEY,value TEXT NOT NULL)`);
      for (const operation of ['INSERT', 'UPDATE', 'DELETE'] as const) {
        const rows = operation === 'UPDATE' ? ['old', 'new'] : [operation === 'DELETE' ? 'old' : 'new'];
        const docWrites = rows
          .map(
            (row) =>
              `INSERT INTO ${tables.documentSources}(anchor,source_hash,revision_hash) VALUES(${row}.anchor,'','invalidated') ON CONFLICT(anchor) DO UPDATE SET source_hash='',revision_hash='invalidated';`,
          )
          .join('\n');
        const passageWrites = rows
          .map(
            (row) =>
              `INSERT INTO ${tables.passageSources}(passage_key,revision_hash) VALUES(json_array(${row}.doc_anchor,${row}.passage_id),'invalidated') ON CONFLICT(passage_key) DO UPDATE SET revision_hash='invalidated';`,
          )
          .join('\n');
        keepCanonicalTrigger(
          db,
          `vector_${id}_document_${operation}`,
          `CREATE TRIGGER vector_${id}_document_${operation} AFTER ${operation} ON evidence_docs
        WHEN EXISTS(SELECT 1 FROM sqlite_master WHERE name='${tables.documents}') BEGIN
        ${docWrites} ${sourceInvalidationFactSql(tables, 'documents')} END`,
        );
        const passageChanged =
          operation === 'UPDATE'
            ? 'AND (old.doc_anchor IS NOT new.doc_anchor OR old.passage_id IS NOT new.passage_id OR old.content IS NOT new.content)'
            : '';
        keepCanonicalTrigger(
          db,
          `vector_${id}_passage_${operation}`,
          `CREATE TRIGGER vector_${id}_passage_${operation} AFTER ${operation} ON evidence_passages
        WHEN EXISTS(SELECT 1 FROM sqlite_master WHERE name='${tables.passages}') ${passageChanged} BEGIN
        ${passageWrites} ${sourceInvalidationFactSql(tables, 'passages')} END`,
        );
      }
      const changed = PASSAGE_PARENT_POLICY_FIELDS.map((field) => `old.${field} IS NOT new.${field}`).join(' OR ');
      for (const operation of ['DELETE', 'UPDATE'] as const) {
        const predicate = operation === 'UPDATE' ? `AND (${changed})` : '';
        const anchors = operation === 'UPDATE' ? 'old.anchor,new.anchor' : 'old.anchor';
        keepCanonicalTrigger(
          db,
          `vector_${id}_parent_${operation}`,
          `CREATE TRIGGER vector_${id}_parent_${operation} AFTER ${operation} ON evidence_docs
        WHEN EXISTS(SELECT 1 FROM sqlite_master WHERE name='${tables.passages}') ${predicate} BEGIN
        INSERT INTO ${tables.passageSources}(passage_key,revision_hash)
        SELECT json_array(doc_anchor,passage_id),'invalidated' FROM evidence_passages WHERE doc_anchor IN (${anchors})
        ON CONFLICT(passage_key) DO UPDATE SET revision_hash='invalidated';
        ${sourceInvalidationFactSql(tables, 'passages')} END`,
        );
      }
      for (const operation of ['INSERT', 'UPDATE'] as const)
        keepCanonicalTrigger(
          db,
          `vector_${id}_suppression_${operation}`,
          `CREATE TRIGGER vector_${id}_suppression_${operation}
      AFTER ${operation} ON message_recall_index_suppressions
      WHEN EXISTS(SELECT 1 FROM sqlite_master WHERE name IN ('${tables.documents}','${tables.passages}')) BEGIN
      INSERT INTO ${tables.passageSources}(passage_key,revision_hash) VALUES(json_array(new.doc_anchor,new.passage_id),'invalidated') ON CONFLICT(passage_key) DO UPDATE SET revision_hash='invalidated';
      INSERT INTO ${tables.documentSources}(anchor,source_hash,revision_hash) VALUES(new.doc_anchor,'','invalidated') ON CONFLICT(anchor) DO UPDATE SET source_hash='',revision_hash='invalidated';
      ${sourceInvalidationFactSql(tables, 'documents')} ${sourceInvalidationFactSql(tables, 'passages')} END`,
        );
    }
  })();
}

const RECOVERY_INDEX = `CREATE INDEX IF NOT EXISTS message_search_answer_recovery
  ON message_search_answer_publications(recovery_order, publication_ref)
  WHERE invocation_id IS NOT NULL AND state='prepared' AND recovery_order IS NOT NULL;`;

/** Memory owns one durable bounded response; messages contain references only. No TTL. */
export const MESSAGE_SEARCH_ANSWER_SCHEMA = `
CREATE TABLE IF NOT EXISTS message_search_answer_publications (
  publication_ref TEXT PRIMARY KEY,
  schema_version INTEGER NOT NULL DEFAULT 1 CHECK(schema_version=1),
  operation_key TEXT NOT NULL UNIQUE,
  owner_user_id TEXT NOT NULL,
  producer_key TEXT NOT NULL,
  producer_cat_id TEXT NOT NULL,
  invocation_id TEXT,
  target_thread_id TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('searching','prepared','failed')),
  response_json TEXT CHECK(response_json IS NULL OR length(response_json) <= 24000),
  response_digest TEXT,
  bound_message_id TEXT,
  block_id TEXT,
  recovery_order INTEGER DEFAULT 0 CHECK(recovery_order IS NULL OR recovery_order >= 0),
  failure_code TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS message_search_answer_invocation
  ON message_search_answer_publications(owner_user_id, producer_cat_id, invocation_id)
  WHERE invocation_id IS NOT NULL;
${RECOVERY_INDEX}
`;

/** V72 upgrades an existing V71 record without rewriting its response or binding. */
export function addMessageSearchAnswerRecoveryColumn(db: Database.Database): void {
  const columns = db.prepare('PRAGMA table_info(message_search_answer_publications)').all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === 'recovery_order'))
    db.exec(
      'ALTER TABLE message_search_answer_publications ADD COLUMN recovery_order INTEGER DEFAULT 0 CHECK(recovery_order IS NULL OR recovery_order >= 0)',
    );
  db.exec(RECOVERY_INDEX);
}

/** Content-free read evidence in the existing memory database; no new profile authority. */
export const PROFILE_READ_SCHEMA = `
CREATE TABLE IF NOT EXISTS profile_read_events (
  event_id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  consumer_cat_id TEXT NOT NULL,
  memory_id TEXT NOT NULL,
  source_revision TEXT NOT NULL,
  principal_kind TEXT NOT NULL CHECK (principal_kind IN ('invocation', 'agent_key')),
  thread_id TEXT,
  invocation_id TEXT,
  occurred_at INTEGER NOT NULL,
  CHECK ((principal_kind = 'invocation' AND thread_id IS NOT NULL AND invocation_id IS NOT NULL)
      OR (principal_kind = 'agent_key' AND thread_id IS NULL AND invocation_id IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_profile_reads_source ON profile_read_events(owner_user_id, memory_id, source_revision, occurred_at);
CREATE TRIGGER IF NOT EXISTS profile_read_events_no_update BEFORE UPDATE ON profile_read_events
BEGIN SELECT RAISE(ABORT, 'Profile read evidence is immutable'); END;
CREATE TRIGGER IF NOT EXISTS profile_read_events_no_delete BEFORE DELETE ON profile_read_events
BEGIN SELECT RAISE(ABORT, 'Profile read evidence is immutable'); END;
`;
