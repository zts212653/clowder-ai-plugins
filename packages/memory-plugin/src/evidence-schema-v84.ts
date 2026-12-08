// Fresh evidence layout from the former Host V84 migrations, excluding the independent Scheduler schema.
// SQLite materializes the FTS shadow tables and automatic indexes when their parent objects are created.
export const EVIDENCE_SCHEMA_V84 = String.raw`
CREATE TABLE schema_version (
    version INTEGER PRIMARY KEY,
    applied_at TEXT NOT NULL
  );

CREATE TABLE evidence_docs (
  anchor TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT,
  keywords TEXT,
  source_path TEXT,
  source_hash TEXT,
  superseded_by TEXT,
  materialized_from TEXT,
  updated_at TEXT NOT NULL
, pack_id TEXT, provenance_tier TEXT, provenance_source TEXT, generalizable INTEGER DEFAULT NULL, authority TEXT DEFAULT 'observed', activation TEXT DEFAULT 'query', verified_at TEXT, source_ids TEXT, summary_of_anchor TEXT, compression_rationale TEXT, contradicts TEXT, invalid_at TEXT, review_cycle_days INTEGER, world_id TEXT, scene_id TEXT, collection_id TEXT, review_status TEXT, first_indexed_at INTEGER NOT NULL DEFAULT 0, drill_down_json TEXT);

CREATE TABLE edges (
  from_anchor TEXT NOT NULL,
  to_anchor TEXT NOT NULL,
  relation TEXT NOT NULL, from_collection_id TEXT, to_collection_id TEXT, edge_sensitivity TEXT, provenance TEXT, created_at TEXT, traversal_count INTEGER DEFAULT 0, last_traversed_at TEXT,
  PRIMARY KEY (from_anchor, to_anchor, relation)
);

CREATE TABLE markers (
  id TEXT PRIMARY KEY,
  content TEXT NOT NULL,
  source TEXT NOT NULL,
  status TEXT DEFAULT 'captured',
  target_kind TEXT,
  created_at TEXT NOT NULL
, source_collection_id TEXT, source_sensitivity TEXT, target_collection_id TEXT, promote_review_status TEXT, secret_scan_fingerprint TEXT);

CREATE TABLE embedding_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE evidence_passages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_anchor TEXT NOT NULL,
  passage_id TEXT NOT NULL,
  content TEXT NOT NULL,
  speaker TEXT,
  position INTEGER,
  created_at TEXT NOT NULL,
  UNIQUE(doc_anchor, passage_id)
);

CREATE VIRTUAL TABLE passage_fts USING fts5(content, content=evidence_passages, content_rowid=rowid, tokenize="unicode61 tokenchars '_-'");

CREATE TRIGGER evidence_passages_ai AFTER INSERT ON evidence_passages BEGIN
  INSERT INTO passage_fts(rowid, content) VALUES (new.rowid, new.content);
END;

CREATE TRIGGER evidence_passages_ad AFTER DELETE ON evidence_passages BEGIN
  INSERT INTO passage_fts(passage_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
END;

CREATE TRIGGER evidence_passages_au AFTER UPDATE ON evidence_passages BEGIN
  INSERT INTO passage_fts(passage_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
  INSERT INTO passage_fts(rowid, content) VALUES (new.rowid, new.content);
END;

CREATE TABLE summary_segments (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  level INTEGER NOT NULL DEFAULT 1,
  from_message_id TEXT NOT NULL,
  to_message_id TEXT NOT NULL,
  message_count INTEGER NOT NULL,
  summary TEXT NOT NULL,
  topic_key TEXT NOT NULL,
  topic_label TEXT NOT NULL,
  boundary_reason TEXT,
  boundary_confidence TEXT DEFAULT 'medium',
  related_segment_ids TEXT,
  candidates TEXT,
  supersedes_segment_ids TEXT,
  model_id TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  generated_at TEXT NOT NULL
);

CREATE INDEX idx_segments_thread ON summary_segments(thread_id);

CREATE INDEX idx_segments_thread_level ON summary_segments(thread_id, level);

CREATE INDEX idx_segments_topic ON summary_segments(topic_key);

CREATE TABLE summary_state (
  thread_id TEXT PRIMARY KEY,
  last_summarized_message_id TEXT,
  pending_message_count INTEGER NOT NULL DEFAULT 0,
  pending_token_count INTEGER NOT NULL DEFAULT 0,
  pending_signal_flags INTEGER NOT NULL DEFAULT 0,
  carry_over INTEGER NOT NULL DEFAULT 0,
  summary_type TEXT NOT NULL DEFAULT 'concat',
  last_abstractive_at TEXT,
  abstractive_token_count INTEGER
, pending_input_revision INTEGER NOT NULL DEFAULT 0);

CREATE INDEX idx_evidence_docs_pack ON evidence_docs(pack_id);

CREATE INDEX idx_evidence_docs_provenance ON evidence_docs(provenance_tier);

CREATE TABLE index_state (
        id TEXT PRIMARY KEY,
        project_path TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL DEFAULT 'missing'
          CHECK(status IN ('missing', 'stale', 'building', 'ready', 'failed')),
        fingerprint TEXT NOT NULL DEFAULT '',
        last_scan_at TEXT,
        snoozed_until TEXT,
        docs_indexed INTEGER DEFAULT 0,
        docs_total INTEGER DEFAULT 0,
        error_message TEXT,
        summary_json TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

CREATE INDEX idx_index_state_project ON index_state(project_path);

CREATE TABLE f163_cohorts (
  thread_id TEXT PRIMARY KEY,
  variant_id TEXT NOT NULL,
  assigned_at TEXT NOT NULL
);

CREATE TABLE f163_suggestions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  capability TEXT NOT NULL,
  target_anchor TEXT NOT NULL,
  action TEXT NOT NULL,
  payload TEXT NOT NULL,
  variant_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE f163_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  log_type TEXT NOT NULL,
  variant_id TEXT NOT NULL,
  effective_flags TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
, origin TEXT DEFAULT 'user');

CREATE INDEX idx_f163_logs_type ON f163_logs(log_type);

CREATE INDEX idx_f163_logs_variant ON f163_logs(variant_id);

CREATE INDEX idx_evidence_docs_world ON evidence_docs(world_id);

CREATE INDEX idx_evidence_docs_world_scene ON evidence_docs(world_id, scene_id);

CREATE INDEX idx_evidence_docs_collection ON evidence_docs(collection_id);

CREATE TABLE recall_events (
          recall_id TEXT PRIMARY KEY,
          cat_id TEXT NOT NULL,
          invocation_id TEXT NOT NULL,
          tool_name TEXT NOT NULL,
          query TEXT NOT NULL,
          mode TEXT,
          scope TEXT,
          candidates_json TEXT NOT NULL,
          result_count INTEGER,
          consumed_json TEXT NOT NULL,
          reformulated INTEGER NOT NULL DEFAULT 0,
          fell_back_to_grep INTEGER NOT NULL DEFAULT 0,
          abandoned INTEGER NOT NULL DEFAULT 0,
          next_graph_resolve_after_read INTEGER NOT NULL DEFAULT 0,
          token_cost INTEGER NOT NULL DEFAULT 0,
          timestamp INTEGER NOT NULL
        , shadow_ranking_json TEXT, result_set_id TEXT, attribution_clarity TEXT, thread_id TEXT DEFAULT '', result_status TEXT, source TEXT NOT NULL DEFAULT 'pull', push_surface TEXT, presented INTEGER NOT NULL DEFAULT 1, inspected INTEGER NOT NULL DEFAULT 0, outcome TEXT, source_event_id TEXT, expansion_funnel_json TEXT);

CREATE INDEX idx_recall_events_cat ON recall_events(cat_id);

CREATE INDEX idx_recall_events_ts ON recall_events(timestamp);

CREATE INDEX idx_recall_events_inv ON recall_events(invocation_id);

CREATE TABLE anchor_recall_metrics (
          anchor TEXT PRIMARY KEY,
          consumed_count_30d INTEGER NOT NULL DEFAULT 0,
          exposure_count_30d INTEGER NOT NULL DEFAULT 0,
          last_consumed_at TEXT,
          dormancy_days INTEGER,
          updated_at TEXT NOT NULL
        );

CREATE INDEX idx_anchor_metrics_dormancy ON anchor_recall_metrics(dormancy_days);

CREATE TABLE global_ctr_baseline (
          doc_kind TEXT PRIMARY KEY,
          mean_ctr REAL NOT NULL DEFAULT 0.2,
          sample_count INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL DEFAULT 0
        );

CREATE TABLE task_trajectories (
          trajectory_id TEXT PRIMARY KEY,
          invocation_id TEXT NOT NULL,
          thread_id TEXT NOT NULL,
          cat_id TEXT NOT NULL,
          task_context TEXT,
          search_event_ids_json TEXT NOT NULL DEFAULT '[]',
          files_read_json TEXT NOT NULL DEFAULT '[]',
          files_modified_json TEXT NOT NULL DEFAULT '[]',
          output_verified INTEGER NOT NULL DEFAULT 0,
          output_verified_signals_json TEXT NOT NULL DEFAULT '[]',
          total_token_cost INTEGER NOT NULL DEFAULT 0,
          duration INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

CREATE INDEX idx_trajectories_inv ON task_trajectories(invocation_id);

CREATE INDEX idx_trajectories_thread ON task_trajectories(thread_id);

CREATE INDEX idx_trajectories_cat ON task_trajectories(cat_id);

CREATE INDEX idx_trajectories_verified ON task_trajectories(output_verified);

CREATE TABLE entity_registry (
          entity_id TEXT PRIMARY KEY,
          entity_type TEXT NOT NULL,
          canonical_name TEXT NOT NULL,
          provenance_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        , stance TEXT NOT NULL DEFAULT 'unknown', visibility_scope TEXT NOT NULL DEFAULT 'workspace', status TEXT NOT NULL DEFAULT 'active');

CREATE TABLE entity_aliases (
          entity_id TEXT NOT NULL,
          alias TEXT NOT NULL,
          alias_norm TEXT NOT NULL,
          provenance_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (entity_id, alias_norm),
          FOREIGN KEY (entity_id) REFERENCES entity_registry(entity_id) ON DELETE CASCADE
        );

CREATE INDEX idx_entity_aliases_norm ON entity_aliases(alias_norm);

CREATE TABLE "entity_mentions_legacy" (
          entity_id TEXT NOT NULL,
          doc_anchor TEXT NOT NULL,
          passage_id TEXT NOT NULL DEFAULT '',
          surface TEXT NOT NULL,
          surface_norm TEXT NOT NULL,
          source TEXT NOT NULL,
          provenance_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY (entity_id, doc_anchor, passage_id, surface_norm),
          FOREIGN KEY (entity_id) REFERENCES entity_registry(entity_id) ON DELETE CASCADE,
          FOREIGN KEY (doc_anchor) REFERENCES evidence_docs(anchor) ON DELETE CASCADE
        );

CREATE INDEX idx_entity_mentions_entity ON "entity_mentions_legacy"(entity_id);

CREATE INDEX idx_entity_mentions_doc ON "entity_mentions_legacy"(doc_anchor);

CREATE INDEX idx_recall_events_thread ON recall_events(thread_id);

CREATE VIRTUAL TABLE evidence_fts USING fts5(
  title, summary, keywords,
  content=evidence_docs, content_rowid=rowid
);

CREATE TRIGGER evidence_docs_ai AFTER INSERT ON evidence_docs BEGIN
  INSERT INTO evidence_fts(rowid, title, summary, keywords) VALUES (new.rowid, new.title, new.summary, new.keywords);
END;

CREATE TRIGGER evidence_docs_ad AFTER DELETE ON evidence_docs BEGIN
  INSERT INTO evidence_fts(evidence_fts, rowid, title, summary, keywords) VALUES ('delete', old.rowid, old.title, old.summary, old.keywords);
END;

CREATE TRIGGER evidence_docs_au AFTER UPDATE ON evidence_docs BEGIN
  INSERT INTO evidence_fts(evidence_fts, rowid, title, summary, keywords) VALUES ('delete', old.rowid, old.title, old.summary, old.keywords);
  INSERT INTO evidence_fts(rowid, title, summary, keywords) VALUES (new.rowid, new.title, new.summary, new.keywords);
END;

CREATE TABLE doc_aliases (
          alias_norm TEXT NOT NULL,
          alias TEXT NOT NULL,
          doc_anchor TEXT NOT NULL,
          source TEXT NOT NULL,
          authority_tier TEXT NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY (alias_norm, doc_anchor)
        );

CREATE INDEX idx_doc_aliases_anchor ON doc_aliases(doc_anchor);

CREATE INDEX idx_recall_events_source ON recall_events(source, push_surface);

CREATE TABLE entity_revision_events (
        revision_id INTEGER PRIMARY KEY AUTOINCREMENT,
        entity_id TEXT NOT NULL,
        operation TEXT NOT NULL CHECK (operation IN ('create', 'update')),
        before_json TEXT,
        after_json TEXT NOT NULL,
        source TEXT NOT NULL,
        actor_id TEXT,
        proposal_id TEXT,
        reason TEXT,
        created_at TEXT NOT NULL
      );

CREATE INDEX idx_entity_revision_events_entity_time
        ON entity_revision_events(entity_id, revision_id);

CREATE TRIGGER entity_revision_events_no_update
      BEFORE UPDATE ON entity_revision_events
      BEGIN
        SELECT RAISE(ABORT, 'entity revision events are append-only');
      END;

CREATE TRIGGER entity_revision_events_no_delete
      BEFORE DELETE ON entity_revision_events
      BEGIN
        SELECT RAISE(ABORT, 'entity revision events are append-only');
      END;

CREATE TABLE lifecycle_traces (
        trace_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        category TEXT,
        source_family TEXT NOT NULL,
        recall_id TEXT,
        thread_id TEXT,
        target_anchor TEXT,
        query_text TEXT,
        claim_kind TEXT,
        check_source TEXT,
        verdict TEXT,
        payload_json TEXT NOT NULL DEFAULT '{}',
        observed_at INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        -- P1 fix: stable idempotency key derived from source event identity.
        -- Preferred: _toolUseId (Claude API tool_use_id, unique per call).
        -- Fallback: invocationId:turnIndex (stable position in event array).
        -- Unlike recall_id (randomUUID() per correlateWindow() call), this is
        -- deterministic across retries of the same source event.
        source_event_id TEXT
      );

CREATE INDEX idx_lifecycle_traces_kind
        ON lifecycle_traces(kind, observed_at);

CREATE INDEX idx_lifecycle_traces_category
        ON lifecycle_traces(kind, category, observed_at);

CREATE INDEX idx_lifecycle_traces_source
        ON lifecycle_traces(source_family, observed_at);

CREATE INDEX idx_lifecycle_traces_recall
        ON lifecycle_traces(recall_id);

CREATE INDEX idx_lifecycle_traces_target
        ON lifecycle_traces(target_anchor);

CREATE INDEX idx_lifecycle_traces_thread
        ON lifecycle_traces(thread_id, observed_at);

CREATE UNIQUE INDEX idx_lifecycle_traces_source_event_dedup
        ON lifecycle_traces(source_event_id, kind) WHERE source_event_id IS NOT NULL;

CREATE TRIGGER lifecycle_traces_no_update
      BEFORE UPDATE ON lifecycle_traces
      BEGIN
        SELECT RAISE(ABORT, 'lifecycle traces are append-only');
      END;

CREATE TRIGGER lifecycle_traces_no_delete
      BEFORE DELETE ON lifecycle_traces
      BEGIN
        SELECT RAISE(ABORT, 'lifecycle traces are append-only');
      END;

CREATE UNIQUE INDEX idx_recall_events_source_event_dedup
        ON recall_events(source_event_id) WHERE source_event_id IS NOT NULL
    ;

CREATE TABLE reflection_outputs (
        output_id TEXT PRIMARY KEY,
        owner_user_id TEXT NOT NULL,
        household_local_date TEXT NOT NULL,
        cat_id TEXT NOT NULL,
        source_ref_json TEXT NOT NULL,
        output_kind TEXT NOT NULL CHECK (
          output_kind IN ('decision', 'correction', 'identity_relationship', 'open_loop', 'desire_cue')
        ),
        normalized_claim TEXT,
        reason TEXT,
        claim_fingerprint TEXT NOT NULL CHECK (length(claim_fingerprint) = 64),
        destination TEXT NOT NULL CHECK (destination IN ('public_evidence', 'f255_private_cue')),
        projection_state TEXT NOT NULL CHECK (projection_state IN ('pending', 'delivered')),
        projection_ref TEXT,
        producer TEXT NOT NULL,
        created_at TEXT NOT NULL,
        delivered_at TEXT,
        CHECK (
          (destination = 'public_evidence' AND normalized_claim IS NOT NULL AND reason IS NOT NULL)
          OR
          (destination = 'f255_private_cue' AND (
            (projection_state = 'pending' AND normalized_claim IS NOT NULL AND reason IS NOT NULL)
            OR
            (projection_state = 'delivered' AND normalized_claim IS NULL AND reason IS NULL)
          ))
        ),
        UNIQUE (owner_user_id, cat_id, destination, output_kind, claim_fingerprint)
      );

CREATE INDEX idx_reflection_outputs_owner_day
        ON reflection_outputs(owner_user_id, household_local_date);

CREATE INDEX idx_reflection_outputs_pending_cues
        ON reflection_outputs(owner_user_id, cat_id, projection_state, destination, created_at);

CREATE INDEX idx_f163_logs_origin ON f163_logs(log_type, origin);

CREATE TABLE message_recall_index_suppressions (
        doc_anchor TEXT NOT NULL,
        passage_id TEXT NOT NULL,
        lease_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('prepared', 'committed')),
        prepared_at TEXT NOT NULL,
        committed_at TEXT,
        PRIMARY KEY (doc_anchor, passage_id, lease_id)
      );

CREATE INDEX idx_message_recall_suppressions_passage
        ON message_recall_index_suppressions(doc_anchor, passage_id, state);

CREATE TABLE message_recall_index_snapshots (
        doc_anchor TEXT NOT NULL,
        passage_id TEXT NOT NULL,
        passage_content TEXT,
        passage_speaker TEXT,
        passage_position INTEGER,
        passage_created_at TEXT,
        doc_title TEXT,
        doc_summary TEXT,
        doc_source_hash TEXT,
        doc_updated_at TEXT,
        PRIMARY KEY (doc_anchor, passage_id)
      );

CREATE TABLE transcript_backfill_files (
          file_path TEXT PRIMARY KEY,
          fingerprint TEXT NOT NULL
        );

CREATE TABLE document_vector_sources (
          anchor TEXT PRIMARY KEY,
          source_hash TEXT NOT NULL
        , revision_hash TEXT);

CREATE TABLE memory_source_revision (id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER NOT NULL);

CREATE TABLE entity_mention_pending_docs (doc_anchor TEXT PRIMARY KEY);

CREATE TABLE entity_mention_generations (
        generation INTEGER PRIMARY KEY AUTOINCREMENT, owner_pid INTEGER NOT NULL,
        phase TEXT NOT NULL CHECK (phase IN ('staging', 'published')), scopes_json TEXT NOT NULL
      );

CREATE TABLE entity_mention_entity_heads (
        entity_id TEXT PRIMARY KEY REFERENCES entity_registry(entity_id) ON DELETE CASCADE,
        generation INTEGER NOT NULL
      );

CREATE TABLE entity_mention_doc_heads (
        doc_anchor TEXT PRIMARY KEY REFERENCES evidence_docs(anchor) ON DELETE CASCADE,
        generation INTEGER NOT NULL
      );

CREATE INDEX idx_entity_mention_entity_generation ON entity_mention_entity_heads(generation);

CREATE INDEX idx_entity_mention_doc_generation ON entity_mention_doc_heads(generation);

CREATE TABLE entity_mention_rows (
        generation INTEGER NOT NULL, entity_id TEXT NOT NULL, doc_anchor TEXT NOT NULL,
        passage_id TEXT NOT NULL DEFAULT '', surface TEXT NOT NULL, surface_norm TEXT NOT NULL,
        source TEXT NOT NULL, provenance_json TEXT NOT NULL, created_at TEXT NOT NULL,
        PRIMARY KEY (generation, entity_id, doc_anchor, passage_id, surface_norm),
        FOREIGN KEY (doc_anchor) REFERENCES evidence_docs(anchor) ON DELETE CASCADE
      );

CREATE INDEX idx_entity_mention_rows_entity ON entity_mention_rows(entity_id, generation);

CREATE INDEX idx_entity_mention_rows_doc ON entity_mention_rows(doc_anchor, generation);

CREATE VIEW entity_mentions AS
        SELECT m.entity_id, m.doc_anchor, m.passage_id, m.surface, m.surface_norm, m.source, m.provenance_json, m.created_at FROM entity_mentions_legacy m
        LEFT JOIN entity_mention_entity_heads e ON e.entity_id = m.entity_id
        LEFT JOIN entity_mention_doc_heads d ON d.doc_anchor = m.doc_anchor
        WHERE MAX(COALESCE(e.generation, 0), COALESCE(d.generation, 0)) = 0
        UNION ALL
        SELECT m.entity_id, m.doc_anchor, m.passage_id, m.surface, m.surface_norm, m.source, m.provenance_json, m.created_at FROM entity_mention_rows m
        JOIN entity_registry r ON r.entity_id = m.entity_id
        LEFT JOIN entity_mention_entity_heads e ON e.entity_id = m.entity_id
        LEFT JOIN entity_mention_doc_heads d ON d.doc_anchor = m.doc_anchor
        WHERE m.generation = MAX(COALESCE(e.generation, 0), COALESCE(d.generation, 0));

CREATE TRIGGER entity_mentions_insert INSTEAD OF INSERT ON entity_mentions BEGIN
      SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM entity_registry WHERE entity_id = NEW.entity_id) THEN RAISE(ABORT, 'FOREIGN KEY constraint failed') END;
      INSERT OR IGNORE INTO entity_mentions_legacy (entity_id, doc_anchor, passage_id, surface, surface_norm, source, provenance_json, created_at) SELECT NEW.entity_id, NEW.doc_anchor, NEW.passage_id, NEW.surface, NEW.surface_norm, NEW.source, NEW.provenance_json, NEW.created_at WHERE (SELECT MAX(COALESCE((SELECT generation FROM entity_mention_entity_heads WHERE entity_id = NEW.entity_id), 0), COALESCE((SELECT generation FROM entity_mention_doc_heads WHERE doc_anchor = NEW.doc_anchor), 0))) = 0;
      INSERT OR IGNORE INTO entity_mention_rows (generation, entity_id, doc_anchor, passage_id, surface, surface_norm, source, provenance_json, created_at) SELECT (SELECT MAX(COALESCE((SELECT generation FROM entity_mention_entity_heads WHERE entity_id = NEW.entity_id), 0), COALESCE((SELECT generation FROM entity_mention_doc_heads WHERE doc_anchor = NEW.doc_anchor), 0))), NEW.entity_id, NEW.doc_anchor, NEW.passage_id, NEW.surface, NEW.surface_norm, NEW.source, NEW.provenance_json, NEW.created_at WHERE (SELECT MAX(COALESCE((SELECT generation FROM entity_mention_entity_heads WHERE entity_id = NEW.entity_id), 0), COALESCE((SELECT generation FROM entity_mention_doc_heads WHERE doc_anchor = NEW.doc_anchor), 0))) > 0;
    END;

CREATE TRIGGER entity_mentions_delete INSTEAD OF DELETE ON entity_mentions BEGIN
      DELETE FROM entity_mentions_legacy WHERE entity_id = OLD.entity_id AND doc_anchor = OLD.doc_anchor AND passage_id = OLD.passage_id AND surface_norm = OLD.surface_norm;
      DELETE FROM entity_mention_rows WHERE entity_id = OLD.entity_id AND doc_anchor = OLD.doc_anchor AND passage_id = OLD.passage_id AND surface_norm = OLD.surface_norm
        AND generation = (SELECT MAX(COALESCE((SELECT generation FROM entity_mention_entity_heads WHERE entity_id = OLD.entity_id), 0), COALESCE((SELECT generation FROM entity_mention_doc_heads WHERE doc_anchor = OLD.doc_anchor), 0)));
    END;

CREATE TRIGGER entity_mention_rows_entity_delete AFTER DELETE ON entity_registry
      BEGIN DELETE FROM entity_mention_rows WHERE entity_id = OLD.entity_id; END;

CREATE TRIGGER memory_revision_evidence_docs_insert AFTER INSERT ON evidence_docs
          BEGIN UPDATE memory_source_revision SET revision = revision + 1 WHERE id = 1; END;

CREATE TRIGGER memory_revision_evidence_docs_update AFTER UPDATE ON evidence_docs
          BEGIN UPDATE memory_source_revision SET revision = revision + 1 WHERE id = 1; END;

CREATE TRIGGER memory_revision_evidence_docs_delete AFTER DELETE ON evidence_docs
          BEGIN UPDATE memory_source_revision SET revision = revision + 1 WHERE id = 1; END;

CREATE TRIGGER memory_revision_evidence_passages_insert AFTER INSERT ON evidence_passages
          BEGIN UPDATE memory_source_revision SET revision = revision + 1 WHERE id = 1; END;

CREATE TRIGGER memory_revision_evidence_passages_update AFTER UPDATE ON evidence_passages
          BEGIN UPDATE memory_source_revision SET revision = revision + 1 WHERE id = 1; END;

CREATE TRIGGER memory_revision_evidence_passages_delete AFTER DELETE ON evidence_passages
          BEGIN UPDATE memory_source_revision SET revision = revision + 1 WHERE id = 1; END;

CREATE TRIGGER memory_revision_entity_registry_insert AFTER INSERT ON entity_registry
          BEGIN UPDATE memory_source_revision SET revision = revision + 1 WHERE id = 1; END;

CREATE TRIGGER memory_revision_entity_registry_update AFTER UPDATE ON entity_registry
          BEGIN UPDATE memory_source_revision SET revision = revision + 1 WHERE id = 1; END;

CREATE TRIGGER memory_revision_entity_registry_delete AFTER DELETE ON entity_registry
          BEGIN UPDATE memory_source_revision SET revision = revision + 1 WHERE id = 1; END;

CREATE TRIGGER memory_revision_entity_aliases_insert AFTER INSERT ON entity_aliases
          BEGIN UPDATE memory_source_revision SET revision = revision + 1 WHERE id = 1; END;

CREATE TRIGGER memory_revision_entity_aliases_update AFTER UPDATE ON entity_aliases
          BEGIN UPDATE memory_source_revision SET revision = revision + 1 WHERE id = 1; END;

CREATE TRIGGER memory_revision_entity_aliases_delete AFTER DELETE ON entity_aliases
          BEGIN UPDATE memory_source_revision SET revision = revision + 1 WHERE id = 1; END;

CREATE TRIGGER memory_mention_pending_evidence_docs_insert AFTER INSERT ON evidence_docs
          BEGIN INSERT INTO entity_mention_pending_docs(doc_anchor)
            SELECT NEW.anchor WHERE EXISTS (SELECT 1 FROM entity_registry LIMIT 1)
              AND NOT EXISTS (SELECT 1 FROM entity_mention_pending_docs WHERE doc_anchor=NEW.anchor); END;

CREATE TRIGGER memory_mention_pending_evidence_docs_update AFTER UPDATE ON evidence_docs
          BEGIN INSERT INTO entity_mention_pending_docs(doc_anchor)
            SELECT NEW.anchor WHERE EXISTS (SELECT 1 FROM entity_registry LIMIT 1)
              AND NOT EXISTS (SELECT 1 FROM entity_mention_pending_docs WHERE doc_anchor=NEW.anchor); END;

CREATE TRIGGER memory_mention_pending_evidence_docs_delete AFTER DELETE ON evidence_docs
          BEGIN INSERT INTO entity_mention_pending_docs(doc_anchor)
            SELECT OLD.anchor WHERE EXISTS (SELECT 1 FROM entity_registry LIMIT 1)
              AND NOT EXISTS (SELECT 1 FROM entity_mention_pending_docs WHERE doc_anchor=OLD.anchor); END;

CREATE TRIGGER memory_mention_pending_evidence_passages_insert AFTER INSERT ON evidence_passages
          BEGIN INSERT INTO entity_mention_pending_docs(doc_anchor)
            SELECT NEW.doc_anchor WHERE EXISTS (SELECT 1 FROM entity_registry LIMIT 1)
              AND NOT EXISTS (SELECT 1 FROM entity_mention_pending_docs WHERE doc_anchor=NEW.doc_anchor); END;

CREATE TRIGGER memory_mention_pending_evidence_passages_update AFTER UPDATE ON evidence_passages
          BEGIN INSERT INTO entity_mention_pending_docs(doc_anchor)
            SELECT NEW.doc_anchor WHERE EXISTS (SELECT 1 FROM entity_registry LIMIT 1)
              AND NOT EXISTS (SELECT 1 FROM entity_mention_pending_docs WHERE doc_anchor=NEW.doc_anchor); END;

CREATE TRIGGER memory_mention_pending_evidence_passages_delete AFTER DELETE ON evidence_passages
          BEGIN INSERT INTO entity_mention_pending_docs(doc_anchor)
            SELECT OLD.doc_anchor WHERE EXISTS (SELECT 1 FROM entity_registry LIMIT 1)
              AND NOT EXISTS (SELECT 1 FROM entity_mention_pending_docs WHERE doc_anchor=OLD.doc_anchor); END;

CREATE TABLE entity_memory_forget_tombstones (
          entity_id TEXT PRIMARY KEY,
          owner_user_id TEXT NOT NULL,
          forgotten_at TEXT NOT NULL
        );

CREATE TABLE entity_memory_owner_action_evidence (
          owner_user_id TEXT NOT NULL,
          entity_id TEXT NOT NULL,
          request_id TEXT NOT NULL,
          action TEXT NOT NULL CHECK (action IN ('correct', 'retire', 'hard_forget')),
          result_revision TEXT,
          result_status TEXT,
          applied_at TEXT NOT NULL,
          PRIMARY KEY (owner_user_id, entity_id, request_id)
        );

CREATE TABLE profile_memory_owner_action_evidence (
          owner_user_id TEXT NOT NULL,
          memory_id TEXT NOT NULL,
          request_id TEXT NOT NULL,
          action TEXT NOT NULL CHECK (action IN ('replace_content', 'hard_forget')),
          command_digest TEXT NOT NULL,
          expected_revision TEXT NOT NULL,
          target_revision TEXT,
          result_revision TEXT,
          prepared_at TEXT NOT NULL,
          applied_at TEXT,
          PRIMARY KEY (owner_user_id, memory_id, request_id)
        );

CREATE TABLE taste_memory_lifecycle (
          owner_user_id TEXT NOT NULL,
          source_path TEXT NOT NULL,
          memory_id TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('active', 'retired', 'forgotten', 'mutating')),
          projected_revision TEXT,
          last_request_id TEXT,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (owner_user_id, source_path),
          UNIQUE (owner_user_id, memory_id)
        );

CREATE TABLE taste_memory_owner_action_evidence (
          owner_user_id TEXT NOT NULL,
          source_path TEXT NOT NULL,
          memory_id TEXT NOT NULL,
          request_id TEXT NOT NULL,
          action TEXT NOT NULL CHECK (action IN ('confirm_takeaway', 'correct', 'retire', 'hard_forget')),
          command_digest TEXT NOT NULL,
          expected_revision TEXT NOT NULL,
          target_revision TEXT,
          result_status TEXT,
          previous_row_exists INTEGER NOT NULL CHECK (previous_row_exists IN (0, 1)),
          previous_status TEXT,
          previous_revision TEXT,
          prepared_at TEXT NOT NULL,
          applied_at TEXT,
          PRIMARY KEY (owner_user_id, source_path, request_id)
        );

CREATE TABLE taste_takeaway_candidates (
          owner_user_id TEXT NOT NULL,
          source_path TEXT NOT NULL,
          based_on_revision TEXT NOT NULL,
          candidate_revision TEXT NOT NULL,
          takeaway TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('pending', 'confirmed', 'stale')),
          source_ref TEXT NOT NULL,
          created_at TEXT NOT NULL,
          decided_at TEXT,
          PRIMARY KEY (owner_user_id, source_path, candidate_revision)
        );

CREATE INDEX idx_taste_takeaway_candidates_pending
          ON taste_takeaway_candidates(owner_user_id, source_path, status, created_at DESC);

CREATE TABLE thread_curation_state (
        owner_user_id TEXT NOT NULL, thread_id TEXT NOT NULL,
        session_id TEXT, provider_identity TEXT NOT NULL,
        summary_revision TEXT NOT NULL, directory_line TEXT NOT NULL,
        backfill_cursor TEXT, backfill_target TEXT, backfill_complete INTEGER NOT NULL DEFAULT 1, backfill_attempt_order INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(owner_user_id, thread_id)
      );

CREATE INDEX idx_thread_curation_backfill_rotation ON thread_curation_state
          (owner_user_id,backfill_complete,backfill_attempt_order,thread_id);

CREATE TRIGGER entity_registry_forget_no_insert
      BEFORE INSERT ON entity_registry
      WHEN EXISTS (
        SELECT 1 FROM entity_memory_forget_tombstones AS forgotten
        WHERE forgotten.entity_id = NEW.entity_id
      )
      BEGIN
        SELECT RAISE(ABORT, 'owner-forgotten Entity cannot be reinserted');
      END;

CREATE TRIGGER entity_registry_forget_no_identity_update
      BEFORE UPDATE OF entity_id ON entity_registry
      WHEN EXISTS (
        SELECT 1 FROM entity_memory_forget_tombstones AS forgotten
        WHERE forgotten.entity_id = NEW.entity_id
      )
      BEGIN
        SELECT RAISE(ABORT, 'owner-forgotten Entity cannot be restored');
      END;

CREATE TRIGGER taste_evidence_docs_fence_insert BEFORE INSERT ON evidence_docs
          WHEN EXISTS (SELECT 1 FROM taste_memory_lifecycle AS life
    WHERE (NEW.anchor = ('doc:' || CASE WHEN life.source_path LIKE 'docs/%'
  THEN substr(life.source_path, 6, length(life.source_path) - 8)
  ELSE substr(life.source_path, 1, length(life.source_path) - 3) END) OR NEW.source_path = life.source_path
      OR NEW.source_path = CASE WHEN life.source_path LIKE 'docs/%'
        THEN substr(life.source_path, 6) ELSE life.source_path END)
    AND (life.status <> 'active' OR (life.projected_revision IS NOT NULL
      AND COALESCE(NEW.source_hash, '') NOT IN (life.projected_revision,
        substr(life.projected_revision, 8), substr(life.projected_revision, 8, 16))))) BEGIN SELECT RAISE(IGNORE); END;

CREATE TRIGGER taste_evidence_docs_fence_update BEFORE UPDATE ON evidence_docs
          WHEN EXISTS (SELECT 1 FROM taste_memory_lifecycle AS life
    WHERE (NEW.anchor = ('doc:' || CASE WHEN life.source_path LIKE 'docs/%'
  THEN substr(life.source_path, 6, length(life.source_path) - 8)
  ELSE substr(life.source_path, 1, length(life.source_path) - 3) END) OR NEW.source_path = life.source_path
      OR NEW.source_path = CASE WHEN life.source_path LIKE 'docs/%'
        THEN substr(life.source_path, 6) ELSE life.source_path END)
    AND (life.status <> 'active' OR (life.projected_revision IS NOT NULL
      AND COALESCE(NEW.source_hash, '') NOT IN (life.projected_revision,
        substr(life.projected_revision, 8), substr(life.projected_revision, 8, 16))))) BEGIN SELECT RAISE(IGNORE); END;

CREATE TRIGGER taste_evidence_passages_fence_insert BEFORE INSERT ON evidence_passages
          WHEN EXISTS (SELECT 1 FROM taste_memory_lifecycle AS life
    WHERE NEW.doc_anchor = ('doc:' || CASE WHEN life.source_path LIKE 'docs/%'
  THEN substr(life.source_path, 6, length(life.source_path) - 8)
  ELSE substr(life.source_path, 1, length(life.source_path) - 3) END) AND (life.status <> 'active'
      OR NOT EXISTS (SELECT 1 FROM evidence_docs AS doc
        WHERE doc.anchor = NEW.doc_anchor AND NOT (EXISTS (SELECT 1 FROM taste_memory_lifecycle AS life
    WHERE (doc.anchor = ('doc:' || CASE WHEN life.source_path LIKE 'docs/%'
  THEN substr(life.source_path, 6, length(life.source_path) - 8)
  ELSE substr(life.source_path, 1, length(life.source_path) - 3) END) OR doc.source_path = life.source_path
      OR doc.source_path = CASE WHEN life.source_path LIKE 'docs/%'
        THEN substr(life.source_path, 6) ELSE life.source_path END)
    AND (life.status <> 'active' OR (life.projected_revision IS NOT NULL
      AND COALESCE(doc.source_hash, '') NOT IN (life.projected_revision,
        substr(life.projected_revision, 8), substr(life.projected_revision, 8, 16))))))))) BEGIN SELECT RAISE(IGNORE); END;

CREATE TRIGGER taste_evidence_passages_fence_update BEFORE UPDATE ON evidence_passages
          WHEN EXISTS (SELECT 1 FROM taste_memory_lifecycle AS life
    WHERE NEW.doc_anchor = ('doc:' || CASE WHEN life.source_path LIKE 'docs/%'
  THEN substr(life.source_path, 6, length(life.source_path) - 8)
  ELSE substr(life.source_path, 1, length(life.source_path) - 3) END) AND (life.status <> 'active'
      OR NOT EXISTS (SELECT 1 FROM evidence_docs AS doc
        WHERE doc.anchor = NEW.doc_anchor AND NOT (EXISTS (SELECT 1 FROM taste_memory_lifecycle AS life
    WHERE (doc.anchor = ('doc:' || CASE WHEN life.source_path LIKE 'docs/%'
  THEN substr(life.source_path, 6, length(life.source_path) - 8)
  ELSE substr(life.source_path, 1, length(life.source_path) - 3) END) OR doc.source_path = life.source_path
      OR doc.source_path = CASE WHEN life.source_path LIKE 'docs/%'
        THEN substr(life.source_path, 6) ELSE life.source_path END)
    AND (life.status <> 'active' OR (life.projected_revision IS NOT NULL
      AND COALESCE(doc.source_hash, '') NOT IN (life.projected_revision,
        substr(life.projected_revision, 8), substr(life.projected_revision, 8, 16))))))))) BEGIN SELECT RAISE(IGNORE); END;

CREATE TRIGGER taste_lifecycle_purge_insert AFTER INSERT ON taste_memory_lifecycle BEGIN 
    DELETE FROM evidence_passages WHERE EXISTS (SELECT 1 FROM taste_memory_lifecycle AS life
    WHERE evidence_passages.doc_anchor = ('doc:' || CASE WHEN life.source_path LIKE 'docs/%'
  THEN substr(life.source_path, 6, length(life.source_path) - 8)
  ELSE substr(life.source_path, 1, length(life.source_path) - 3) END) AND (life.status <> 'active'
      OR NOT EXISTS (SELECT 1 FROM evidence_docs AS doc
        WHERE doc.anchor = evidence_passages.doc_anchor AND NOT (EXISTS (SELECT 1 FROM taste_memory_lifecycle AS life
    WHERE (doc.anchor = ('doc:' || CASE WHEN life.source_path LIKE 'docs/%'
  THEN substr(life.source_path, 6, length(life.source_path) - 8)
  ELSE substr(life.source_path, 1, length(life.source_path) - 3) END) OR doc.source_path = life.source_path
      OR doc.source_path = CASE WHEN life.source_path LIKE 'docs/%'
        THEN substr(life.source_path, 6) ELSE life.source_path END)
    AND (life.status <> 'active' OR (life.projected_revision IS NOT NULL
      AND COALESCE(doc.source_hash, '') NOT IN (life.projected_revision,
        substr(life.projected_revision, 8), substr(life.projected_revision, 8, 16)))))))))
      OR doc_anchor IN (SELECT anchor FROM evidence_docs WHERE EXISTS (SELECT 1 FROM taste_memory_lifecycle AS life
    WHERE (evidence_docs.anchor = ('doc:' || CASE WHEN life.source_path LIKE 'docs/%'
  THEN substr(life.source_path, 6, length(life.source_path) - 8)
  ELSE substr(life.source_path, 1, length(life.source_path) - 3) END) OR evidence_docs.source_path = life.source_path
      OR evidence_docs.source_path = CASE WHEN life.source_path LIKE 'docs/%'
        THEN substr(life.source_path, 6) ELSE life.source_path END)
    AND (life.status <> 'active' OR (life.projected_revision IS NOT NULL
      AND COALESCE(evidence_docs.source_hash, '') NOT IN (life.projected_revision,
        substr(life.projected_revision, 8), substr(life.projected_revision, 8, 16))))));
    DELETE FROM evidence_docs WHERE EXISTS (SELECT 1 FROM taste_memory_lifecycle AS life
    WHERE (evidence_docs.anchor = ('doc:' || CASE WHEN life.source_path LIKE 'docs/%'
  THEN substr(life.source_path, 6, length(life.source_path) - 8)
  ELSE substr(life.source_path, 1, length(life.source_path) - 3) END) OR evidence_docs.source_path = life.source_path
      OR evidence_docs.source_path = CASE WHEN life.source_path LIKE 'docs/%'
        THEN substr(life.source_path, 6) ELSE life.source_path END)
    AND (life.status <> 'active' OR (life.projected_revision IS NOT NULL
      AND COALESCE(evidence_docs.source_hash, '') NOT IN (life.projected_revision,
        substr(life.projected_revision, 8), substr(life.projected_revision, 8, 16)))));
   END;

CREATE TRIGGER taste_lifecycle_purge_update AFTER UPDATE ON taste_memory_lifecycle BEGIN 
    DELETE FROM evidence_passages WHERE EXISTS (SELECT 1 FROM taste_memory_lifecycle AS life
    WHERE evidence_passages.doc_anchor = ('doc:' || CASE WHEN life.source_path LIKE 'docs/%'
  THEN substr(life.source_path, 6, length(life.source_path) - 8)
  ELSE substr(life.source_path, 1, length(life.source_path) - 3) END) AND (life.status <> 'active'
      OR NOT EXISTS (SELECT 1 FROM evidence_docs AS doc
        WHERE doc.anchor = evidence_passages.doc_anchor AND NOT (EXISTS (SELECT 1 FROM taste_memory_lifecycle AS life
    WHERE (doc.anchor = ('doc:' || CASE WHEN life.source_path LIKE 'docs/%'
  THEN substr(life.source_path, 6, length(life.source_path) - 8)
  ELSE substr(life.source_path, 1, length(life.source_path) - 3) END) OR doc.source_path = life.source_path
      OR doc.source_path = CASE WHEN life.source_path LIKE 'docs/%'
        THEN substr(life.source_path, 6) ELSE life.source_path END)
    AND (life.status <> 'active' OR (life.projected_revision IS NOT NULL
      AND COALESCE(doc.source_hash, '') NOT IN (life.projected_revision,
        substr(life.projected_revision, 8), substr(life.projected_revision, 8, 16)))))))))
      OR doc_anchor IN (SELECT anchor FROM evidence_docs WHERE EXISTS (SELECT 1 FROM taste_memory_lifecycle AS life
    WHERE (evidence_docs.anchor = ('doc:' || CASE WHEN life.source_path LIKE 'docs/%'
  THEN substr(life.source_path, 6, length(life.source_path) - 8)
  ELSE substr(life.source_path, 1, length(life.source_path) - 3) END) OR evidence_docs.source_path = life.source_path
      OR evidence_docs.source_path = CASE WHEN life.source_path LIKE 'docs/%'
        THEN substr(life.source_path, 6) ELSE life.source_path END)
    AND (life.status <> 'active' OR (life.projected_revision IS NOT NULL
      AND COALESCE(evidence_docs.source_hash, '') NOT IN (life.projected_revision,
        substr(life.projected_revision, 8), substr(life.projected_revision, 8, 16))))));
    DELETE FROM evidence_docs WHERE EXISTS (SELECT 1 FROM taste_memory_lifecycle AS life
    WHERE (evidence_docs.anchor = ('doc:' || CASE WHEN life.source_path LIKE 'docs/%'
  THEN substr(life.source_path, 6, length(life.source_path) - 8)
  ELSE substr(life.source_path, 1, length(life.source_path) - 3) END) OR evidence_docs.source_path = life.source_path
      OR evidence_docs.source_path = CASE WHEN life.source_path LIKE 'docs/%'
        THEN substr(life.source_path, 6) ELSE life.source_path END)
    AND (life.status <> 'active' OR (life.projected_revision IS NOT NULL
      AND COALESCE(evidence_docs.source_hash, '') NOT IN (life.projected_revision,
        substr(life.projected_revision, 8), substr(life.projected_revision, 8, 16)))));
   END;

CREATE TABLE memory_cue_context_opportunities (
  opportunity_id TEXT PRIMARY KEY,
  scope_key TEXT NOT NULL,
  context_epoch INTEGER NOT NULL CHECK(context_epoch > 0),
  source_message_id TEXT NOT NULL,
  consumer_cat_id TEXT NOT NULL,
  variant TEXT NOT NULL CHECK(variant IN ('fresh_context_sources','authorized_task_sources')),
  evidence_json TEXT NOT NULL,
  ingress_json TEXT NOT NULL,
  authority_digest TEXT NOT NULL,
  omissions_json TEXT NOT NULL DEFAULT '[]',
  occurred_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  committed_generation_id TEXT,
  UNIQUE(scope_key, context_epoch, consumer_cat_id)
);

CREATE INDEX idx_entity_revision_events_proposal_effect
        ON entity_revision_events(entity_id, actor_id, proposal_id, revision_id)
        WHERE source = 'proposal-approval';

CREATE TABLE message_search_answer_publications (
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

CREATE UNIQUE INDEX message_search_answer_invocation
  ON message_search_answer_publications(owner_user_id, producer_cat_id, invocation_id)
  WHERE invocation_id IS NOT NULL;

CREATE INDEX message_search_answer_recovery
  ON message_search_answer_publications(recovery_order, publication_ref)
  WHERE invocation_id IS NOT NULL AND state='prepared' AND recovery_order IS NOT NULL;

CREATE INDEX idx_message_passage_date
        ON evidence_passages(doc_anchor, created_at, passage_id);

CREATE TABLE profile_read_events (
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

CREATE INDEX idx_profile_reads_source ON profile_read_events(owner_user_id, memory_id, source_revision, occurred_at);

CREATE TRIGGER profile_read_events_no_update BEFORE UPDATE ON profile_read_events
BEGIN SELECT RAISE(ABORT, 'Profile read evidence is immutable'); END;

CREATE TRIGGER profile_read_events_no_delete BEFORE DELETE ON profile_read_events
BEGIN SELECT RAISE(ABORT, 'Profile read evidence is immutable'); END;

CREATE TABLE memory_matters (
  matter_id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  status TEXT NOT NULL CHECK (status IN ('active', 'retired')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
, description_author_json TEXT CHECK (description_author_json IS NULL OR json_valid(description_author_json)), description_entry_id TEXT, access_guards_json TEXT CHECK (access_guards_json IS NULL OR json_valid(access_guards_json)));

CREATE INDEX idx_memory_matters_owner ON memory_matters(owner_user_id, matter_id);

CREATE TABLE memory_matter_entries (
  entry_id TEXT PRIMARY KEY,
  matter_id TEXT NOT NULL REFERENCES memory_matters(matter_id) ON DELETE CASCADE,
  source_key TEXT NOT NULL,
  source_json TEXT NOT NULL CHECK (json_valid(source_json)),
  status TEXT NOT NULL CHECK (status IN ('active', 'superseded', 'retired')),
  superseded_by TEXT,
  created_at INTEGER NOT NULL, summary TEXT, summary_author_json TEXT CHECK (summary_author_json IS NULL OR json_valid(summary_author_json)),
  UNIQUE(matter_id, source_key)
);

CREATE INDEX idx_memory_matter_entries ON memory_matter_entries(matter_id, entry_id);

CREATE TABLE memory_matter_requests (
  owner_user_id TEXT NOT NULL,
  actor_key TEXT NOT NULL,
  request_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  matter_id TEXT NOT NULL,
  result_json TEXT NOT NULL CHECK (json_valid(result_json)),
  PRIMARY KEY(owner_user_id, actor_key, request_id)
);

CREATE TABLE memory_matter_forget_fences (
  owner_user_id TEXT NOT NULL,
  matter_id TEXT NOT NULL,
  forgotten_at INTEGER NOT NULL,
  PRIMARY KEY(owner_user_id, matter_id)
);

CREATE INDEX idx_memory_matters_discovery ON memory_matters(owner_user_id, updated_at DESC, matter_id);

CREATE INDEX idx_memory_matter_thread ON memory_matter_entries(matter_id, status, json_extract(source_json, '$.threadId'));

CREATE VIEW memory_matter_source_text AS
  SELECT rowid, title || char(10) || description AS text FROM memory_matters;

CREATE VIRTUAL TABLE memory_matter_search USING fts5(
  text, content=memory_matter_source_text, content_rowid=rowid, tokenize='trigram'
);

CREATE TRIGGER memory_matter_search_insert AFTER INSERT ON memory_matters BEGIN
  INSERT INTO memory_matter_search(rowid,text) VALUES(new.rowid, new.title || char(10) || new.description);
END;

CREATE TRIGGER memory_matter_search_delete AFTER DELETE ON memory_matters BEGIN
  INSERT INTO memory_matter_search(memory_matter_search,rowid,text) VALUES('delete', old.rowid, old.title || char(10) || old.description);
END;

CREATE TRIGGER memory_matter_search_update AFTER UPDATE OF title, description ON memory_matters BEGIN
  INSERT INTO memory_matter_search(memory_matter_search,rowid,text) VALUES('delete', old.rowid, old.title || char(10) || old.description);
  INSERT INTO memory_matter_search(rowid,text) VALUES(new.rowid, new.title || char(10) || new.description);
END;

CREATE TABLE "memory_cue_events" (
          event_id TEXT PRIMARY KEY,
          idempotency_key TEXT NOT NULL UNIQUE,
          cue_id TEXT NOT NULL,
          opportunity_id TEXT NOT NULL,
          owner_user_id TEXT NOT NULL,
          thread_id TEXT NOT NULL,
          invocation_id TEXT NOT NULL,
          consumer_cat_id TEXT NOT NULL,
          resolver_family TEXT NOT NULL CHECK (
            resolver_family IN (
              'person_entity', 'operational_precedent', 'taste', 'profile', 'event', 'decision',
              'project_knowledge', 'cat_owned_seed', 'thread_overview', 'matter'
            , 'message_evidence')
          ),
          source_anchor TEXT NOT NULL,
          source_revision TEXT NOT NULL,
          axis TEXT NOT NULL CHECK (axis IN ('consumption', 'invalidation')),
          consumption_outcome TEXT CHECK (
            consumption_outcome IN ('presented', 'drilled', 'applied', 'dismissed')
          ),
          invalidation_reason TEXT CHECK (
            invalidation_reason IN ('source_corrected', 'source_forgotten', 'scope_revoked', 'superseded', 'expired')
          ),
          catalog_version INTEGER NOT NULL,
          resolver_version INTEGER NOT NULL,
          occurred_at INTEGER NOT NULL,
          created_at TEXT NOT NULL,
      read_origin TEXT NOT NULL DEFAULT 'push' CHECK (read_origin IN ('push', 'explicit_read')),
      read_details_json TEXT CHECK (read_details_json IS NULL OR json_valid(read_details_json)),
          CHECK (
            (axis = 'consumption' AND consumption_outcome IS NOT NULL AND invalidation_reason IS NULL)
            OR
            (axis = 'invalidation' AND invalidation_reason IS NOT NULL AND consumption_outcome IS NULL)
          )
        ,
      CHECK (CASE WHEN resolver_family = 'matter' THEN
        read_origin = 'explicit_read' AND read_details_json IS NOT NULL
        AND json_type(read_details_json) IS 'object'
        AND json_type(read_details_json, '$.matterId') IS 'text'
        AND length(json_extract(read_details_json, '$.matterId')) BETWEEN 1 AND 200
        AND json_type(read_details_json, '$.pageRevision') IS 'integer'
        AND json_extract(read_details_json, '$.pageRevision') > 0
        AND json_type(read_details_json, '$.entries') IS 'array'
        AND json_array_length(read_details_json, '$.entries') BETWEEN 1 AND 1000
        AND json_remove(read_details_json, '$.matterId', '$.pageRevision', '$.entries') = '{}'
        AND (axis = 'invalidation' OR consumption_outcome IN ('presented', 'drilled'))
      ELSE (read_origin = 'push' OR (read_origin = 'explicit_read' AND opportunity_id LIKE 'preparation-%')) AND read_details_json IS NULL END)
    );

CREATE INDEX idx_memory_cue_events_cue_scope
          ON memory_cue_events(owner_user_id, thread_id, invocation_id, consumer_cat_id, cue_id, occurred_at);

CREATE INDEX idx_memory_cue_events_opportunity
          ON memory_cue_events(owner_user_id, opportunity_id, occurred_at);

CREATE TRIGGER memory_cue_events_no_update
        BEFORE UPDATE ON memory_cue_events
        BEGIN
          SELECT RAISE(ABORT, 'memory cue events are append-only');
        END;

CREATE TRIGGER memory_cue_events_no_delete
        BEFORE DELETE ON memory_cue_events
        BEGIN
          SELECT RAISE(ABORT, 'memory cue events are append-only');
        END;

CREATE INDEX idx_memory_cue_events_source
        ON memory_cue_events(owner_user_id, resolver_family, source_anchor, occurred_at);

CREATE TABLE memory_cue_preparation_opportunities (
    opportunity_id TEXT PRIMARY KEY,
    owner_user_id TEXT NOT NULL, thread_id TEXT NOT NULL, invocation_id TEXT NOT NULL,
    consumer_cat_id TEXT NOT NULL, context_epoch INTEGER NOT NULL CHECK(context_epoch > 0),
    source_message_id TEXT NOT NULL, project_path TEXT NOT NULL, activity TEXT NOT NULL CHECK(activity IN ('html','video')),
    query_digest TEXT NOT NULL, occurred_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
    coordinates_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(coordinates_json)),
    result_status TEXT NOT NULL DEFAULT 'received', discovery_version TEXT,
    source_ids_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(source_ids_json)),
    discovery_sources_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(discovery_sources_json))
  );

CREATE INDEX idx_memory_preparation_context ON memory_cue_preparation_opportunities
    (owner_user_id,thread_id,consumer_cat_id,context_epoch,activity,query_digest);

CREATE TABLE vector_generations(id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('building','ready')));

CREATE TABLE passage_vector_sources(passage_key TEXT PRIMARY KEY,revision_hash TEXT);

CREATE TRIGGER vector_g0_document_INSERT AFTER INSERT ON evidence_docs
        WHEN EXISTS(SELECT 1 FROM sqlite_master WHERE name='evidence_vectors') BEGIN
        INSERT INTO document_vector_sources(anchor,source_hash,revision_hash) VALUES(new.anchor,'','invalidated') ON CONFLICT(anchor) DO UPDATE SET source_hash='',revision_hash='invalidated'; INSERT INTO embedding_meta(key,value) VALUES('vector_invalidation_epoch','1')
    ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1;
    INSERT INTO embedding_meta(key,value) SELECT 'vector_invalidation_quarantined','1' WHERE EXISTS(SELECT 1 FROM sqlite_master WHERE name='evidence_vectors') AND NOT EXISTS(SELECT 1 FROM pragma_table_info('cat_cafe_vector_ready_g0_documents','temp'))
    ON CONFLICT(key) DO UPDATE SET value='1'; END;

CREATE TRIGGER vector_g0_passage_INSERT AFTER INSERT ON evidence_passages
        WHEN EXISTS(SELECT 1 FROM sqlite_master WHERE name='passage_vectors')  BEGIN
        INSERT INTO passage_vector_sources(passage_key,revision_hash) VALUES(json_array(new.doc_anchor,new.passage_id),'invalidated') ON CONFLICT(passage_key) DO UPDATE SET revision_hash='invalidated'; INSERT INTO embedding_meta(key,value) VALUES('vector_invalidation_epoch','1')
    ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1;
    INSERT INTO embedding_meta(key,value) SELECT 'vector_invalidation_quarantined','1' WHERE EXISTS(SELECT 1 FROM sqlite_master WHERE name='passage_vectors') AND NOT EXISTS(SELECT 1 FROM pragma_table_info('cat_cafe_vector_ready_g0_passages','temp'))
    ON CONFLICT(key) DO UPDATE SET value='1'; END;

CREATE TRIGGER vector_g0_document_UPDATE AFTER UPDATE ON evidence_docs
        WHEN EXISTS(SELECT 1 FROM sqlite_master WHERE name='evidence_vectors') BEGIN
        INSERT INTO document_vector_sources(anchor,source_hash,revision_hash) VALUES(old.anchor,'','invalidated') ON CONFLICT(anchor) DO UPDATE SET source_hash='',revision_hash='invalidated';
INSERT INTO document_vector_sources(anchor,source_hash,revision_hash) VALUES(new.anchor,'','invalidated') ON CONFLICT(anchor) DO UPDATE SET source_hash='',revision_hash='invalidated'; INSERT INTO embedding_meta(key,value) VALUES('vector_invalidation_epoch','1')
    ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1;
    INSERT INTO embedding_meta(key,value) SELECT 'vector_invalidation_quarantined','1' WHERE EXISTS(SELECT 1 FROM sqlite_master WHERE name='evidence_vectors') AND NOT EXISTS(SELECT 1 FROM pragma_table_info('cat_cafe_vector_ready_g0_documents','temp'))
    ON CONFLICT(key) DO UPDATE SET value='1'; END;

CREATE TRIGGER vector_g0_passage_UPDATE AFTER UPDATE ON evidence_passages
        WHEN EXISTS(SELECT 1 FROM sqlite_master WHERE name='passage_vectors') AND (old.doc_anchor IS NOT new.doc_anchor OR old.passage_id IS NOT new.passage_id OR old.content IS NOT new.content) BEGIN
        INSERT INTO passage_vector_sources(passage_key,revision_hash) VALUES(json_array(old.doc_anchor,old.passage_id),'invalidated') ON CONFLICT(passage_key) DO UPDATE SET revision_hash='invalidated';
INSERT INTO passage_vector_sources(passage_key,revision_hash) VALUES(json_array(new.doc_anchor,new.passage_id),'invalidated') ON CONFLICT(passage_key) DO UPDATE SET revision_hash='invalidated'; INSERT INTO embedding_meta(key,value) VALUES('vector_invalidation_epoch','1')
    ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1;
    INSERT INTO embedding_meta(key,value) SELECT 'vector_invalidation_quarantined','1' WHERE EXISTS(SELECT 1 FROM sqlite_master WHERE name='passage_vectors') AND NOT EXISTS(SELECT 1 FROM pragma_table_info('cat_cafe_vector_ready_g0_passages','temp'))
    ON CONFLICT(key) DO UPDATE SET value='1'; END;

CREATE TRIGGER vector_g0_document_DELETE AFTER DELETE ON evidence_docs
        WHEN EXISTS(SELECT 1 FROM sqlite_master WHERE name='evidence_vectors') BEGIN
        INSERT INTO document_vector_sources(anchor,source_hash,revision_hash) VALUES(old.anchor,'','invalidated') ON CONFLICT(anchor) DO UPDATE SET source_hash='',revision_hash='invalidated'; INSERT INTO embedding_meta(key,value) VALUES('vector_invalidation_epoch','1')
    ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1;
    INSERT INTO embedding_meta(key,value) SELECT 'vector_invalidation_quarantined','1' WHERE EXISTS(SELECT 1 FROM sqlite_master WHERE name='evidence_vectors') AND NOT EXISTS(SELECT 1 FROM pragma_table_info('cat_cafe_vector_ready_g0_documents','temp'))
    ON CONFLICT(key) DO UPDATE SET value='1'; END;

CREATE TRIGGER vector_g0_passage_DELETE AFTER DELETE ON evidence_passages
        WHEN EXISTS(SELECT 1 FROM sqlite_master WHERE name='passage_vectors')  BEGIN
        INSERT INTO passage_vector_sources(passage_key,revision_hash) VALUES(json_array(old.doc_anchor,old.passage_id),'invalidated') ON CONFLICT(passage_key) DO UPDATE SET revision_hash='invalidated'; INSERT INTO embedding_meta(key,value) VALUES('vector_invalidation_epoch','1')
    ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1;
    INSERT INTO embedding_meta(key,value) SELECT 'vector_invalidation_quarantined','1' WHERE EXISTS(SELECT 1 FROM sqlite_master WHERE name='passage_vectors') AND NOT EXISTS(SELECT 1 FROM pragma_table_info('cat_cafe_vector_ready_g0_passages','temp'))
    ON CONFLICT(key) DO UPDATE SET value='1'; END;

CREATE TRIGGER vector_g0_parent_DELETE AFTER DELETE ON evidence_docs
        WHEN EXISTS(SELECT 1 FROM sqlite_master WHERE name='passage_vectors')  BEGIN
        INSERT INTO passage_vector_sources(passage_key,revision_hash)
        SELECT json_array(doc_anchor,passage_id),'invalidated' FROM evidence_passages WHERE doc_anchor IN (old.anchor)
        ON CONFLICT(passage_key) DO UPDATE SET revision_hash='invalidated';
        INSERT INTO embedding_meta(key,value) VALUES('vector_invalidation_epoch','1')
    ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1;
    INSERT INTO embedding_meta(key,value) SELECT 'vector_invalidation_quarantined','1' WHERE EXISTS(SELECT 1 FROM sqlite_master WHERE name='passage_vectors') AND NOT EXISTS(SELECT 1 FROM pragma_table_info('cat_cafe_vector_ready_g0_passages','temp'))
    ON CONFLICT(key) DO UPDATE SET value='1'; END;

CREATE TRIGGER vector_g0_parent_UPDATE AFTER UPDATE ON evidence_docs
        WHEN EXISTS(SELECT 1 FROM sqlite_master WHERE name='passage_vectors') AND (old.anchor IS NOT new.anchor OR old.kind IS NOT new.kind OR old.status IS NOT new.status OR old.source_path IS NOT new.source_path OR old.pack_id IS NOT new.pack_id OR old.collection_id IS NOT new.collection_id OR old.review_status IS NOT new.review_status OR old.world_id IS NOT new.world_id OR old.scene_id IS NOT new.scene_id OR old.activation IS NOT new.activation OR old.provenance_tier IS NOT new.provenance_tier OR old.provenance_source IS NOT new.provenance_source OR old.generalizable IS NOT new.generalizable) BEGIN
        INSERT INTO passage_vector_sources(passage_key,revision_hash)
        SELECT json_array(doc_anchor,passage_id),'invalidated' FROM evidence_passages WHERE doc_anchor IN (old.anchor,new.anchor)
        ON CONFLICT(passage_key) DO UPDATE SET revision_hash='invalidated';
        INSERT INTO embedding_meta(key,value) VALUES('vector_invalidation_epoch','1')
    ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1;
    INSERT INTO embedding_meta(key,value) SELECT 'vector_invalidation_quarantined','1' WHERE EXISTS(SELECT 1 FROM sqlite_master WHERE name='passage_vectors') AND NOT EXISTS(SELECT 1 FROM pragma_table_info('cat_cafe_vector_ready_g0_passages','temp'))
    ON CONFLICT(key) DO UPDATE SET value='1'; END;

CREATE TRIGGER vector_g0_suppression_INSERT
      AFTER INSERT ON message_recall_index_suppressions
      WHEN EXISTS(SELECT 1 FROM sqlite_master WHERE name IN ('evidence_vectors','passage_vectors')) BEGIN
      INSERT INTO passage_vector_sources(passage_key,revision_hash) VALUES(json_array(new.doc_anchor,new.passage_id),'invalidated') ON CONFLICT(passage_key) DO UPDATE SET revision_hash='invalidated';
      INSERT INTO document_vector_sources(anchor,source_hash,revision_hash) VALUES(new.doc_anchor,'','invalidated') ON CONFLICT(anchor) DO UPDATE SET source_hash='',revision_hash='invalidated';
      INSERT INTO embedding_meta(key,value) VALUES('vector_invalidation_epoch','1')
    ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1;
    INSERT INTO embedding_meta(key,value) SELECT 'vector_invalidation_quarantined','1' WHERE EXISTS(SELECT 1 FROM sqlite_master WHERE name='evidence_vectors') AND NOT EXISTS(SELECT 1 FROM pragma_table_info('cat_cafe_vector_ready_g0_documents','temp'))
    ON CONFLICT(key) DO UPDATE SET value='1'; INSERT INTO embedding_meta(key,value) VALUES('vector_invalidation_epoch','1')
    ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1;
    INSERT INTO embedding_meta(key,value) SELECT 'vector_invalidation_quarantined','1' WHERE EXISTS(SELECT 1 FROM sqlite_master WHERE name='passage_vectors') AND NOT EXISTS(SELECT 1 FROM pragma_table_info('cat_cafe_vector_ready_g0_passages','temp'))
    ON CONFLICT(key) DO UPDATE SET value='1'; END;

CREATE TRIGGER vector_g0_suppression_UPDATE
      AFTER UPDATE ON message_recall_index_suppressions
      WHEN EXISTS(SELECT 1 FROM sqlite_master WHERE name IN ('evidence_vectors','passage_vectors')) BEGIN
      INSERT INTO passage_vector_sources(passage_key,revision_hash) VALUES(json_array(new.doc_anchor,new.passage_id),'invalidated') ON CONFLICT(passage_key) DO UPDATE SET revision_hash='invalidated';
      INSERT INTO document_vector_sources(anchor,source_hash,revision_hash) VALUES(new.doc_anchor,'','invalidated') ON CONFLICT(anchor) DO UPDATE SET source_hash='',revision_hash='invalidated';
      INSERT INTO embedding_meta(key,value) VALUES('vector_invalidation_epoch','1')
    ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1;
    INSERT INTO embedding_meta(key,value) SELECT 'vector_invalidation_quarantined','1' WHERE EXISTS(SELECT 1 FROM sqlite_master WHERE name='evidence_vectors') AND NOT EXISTS(SELECT 1 FROM pragma_table_info('cat_cafe_vector_ready_g0_documents','temp'))
    ON CONFLICT(key) DO UPDATE SET value='1'; INSERT INTO embedding_meta(key,value) VALUES('vector_invalidation_epoch','1')
    ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1;
    INSERT INTO embedding_meta(key,value) SELECT 'vector_invalidation_quarantined','1' WHERE EXISTS(SELECT 1 FROM sqlite_master WHERE name='passage_vectors') AND NOT EXISTS(SELECT 1 FROM pragma_table_info('cat_cafe_vector_ready_g0_passages','temp'))
    ON CONFLICT(key) DO UPDATE SET value='1'; END;

CREATE TABLE document_vector_sources_g1(anchor TEXT PRIMARY KEY,source_hash TEXT NOT NULL,revision_hash TEXT);

CREATE TABLE passage_vector_sources_g1(passage_key TEXT PRIMARY KEY,revision_hash TEXT);

CREATE TABLE embedding_meta_g1(key TEXT PRIMARY KEY,value TEXT NOT NULL);

CREATE TRIGGER vector_g1_document_INSERT AFTER INSERT ON evidence_docs
        WHEN EXISTS(SELECT 1 FROM sqlite_master WHERE name='evidence_vectors_g1') BEGIN
        INSERT INTO document_vector_sources_g1(anchor,source_hash,revision_hash) VALUES(new.anchor,'','invalidated') ON CONFLICT(anchor) DO UPDATE SET source_hash='',revision_hash='invalidated'; INSERT INTO embedding_meta_g1(key,value) VALUES('vector_invalidation_epoch','1')
    ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1;
    INSERT INTO embedding_meta_g1(key,value) SELECT 'vector_invalidation_quarantined','1' WHERE EXISTS(SELECT 1 FROM sqlite_master WHERE name='evidence_vectors_g1') AND NOT EXISTS(SELECT 1 FROM pragma_table_info('cat_cafe_vector_ready_g1_documents','temp'))
    ON CONFLICT(key) DO UPDATE SET value='1'; END;

CREATE TRIGGER vector_g1_passage_INSERT AFTER INSERT ON evidence_passages
        WHEN EXISTS(SELECT 1 FROM sqlite_master WHERE name='passage_vectors_g1')  BEGIN
        INSERT INTO passage_vector_sources_g1(passage_key,revision_hash) VALUES(json_array(new.doc_anchor,new.passage_id),'invalidated') ON CONFLICT(passage_key) DO UPDATE SET revision_hash='invalidated'; INSERT INTO embedding_meta_g1(key,value) VALUES('vector_invalidation_epoch','1')
    ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1;
    INSERT INTO embedding_meta_g1(key,value) SELECT 'vector_invalidation_quarantined','1' WHERE EXISTS(SELECT 1 FROM sqlite_master WHERE name='passage_vectors_g1') AND NOT EXISTS(SELECT 1 FROM pragma_table_info('cat_cafe_vector_ready_g1_passages','temp'))
    ON CONFLICT(key) DO UPDATE SET value='1'; END;

CREATE TRIGGER vector_g1_document_UPDATE AFTER UPDATE ON evidence_docs
        WHEN EXISTS(SELECT 1 FROM sqlite_master WHERE name='evidence_vectors_g1') BEGIN
        INSERT INTO document_vector_sources_g1(anchor,source_hash,revision_hash) VALUES(old.anchor,'','invalidated') ON CONFLICT(anchor) DO UPDATE SET source_hash='',revision_hash='invalidated';
INSERT INTO document_vector_sources_g1(anchor,source_hash,revision_hash) VALUES(new.anchor,'','invalidated') ON CONFLICT(anchor) DO UPDATE SET source_hash='',revision_hash='invalidated'; INSERT INTO embedding_meta_g1(key,value) VALUES('vector_invalidation_epoch','1')
    ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1;
    INSERT INTO embedding_meta_g1(key,value) SELECT 'vector_invalidation_quarantined','1' WHERE EXISTS(SELECT 1 FROM sqlite_master WHERE name='evidence_vectors_g1') AND NOT EXISTS(SELECT 1 FROM pragma_table_info('cat_cafe_vector_ready_g1_documents','temp'))
    ON CONFLICT(key) DO UPDATE SET value='1'; END;

CREATE TRIGGER vector_g1_passage_UPDATE AFTER UPDATE ON evidence_passages
        WHEN EXISTS(SELECT 1 FROM sqlite_master WHERE name='passage_vectors_g1') AND (old.doc_anchor IS NOT new.doc_anchor OR old.passage_id IS NOT new.passage_id OR old.content IS NOT new.content) BEGIN
        INSERT INTO passage_vector_sources_g1(passage_key,revision_hash) VALUES(json_array(old.doc_anchor,old.passage_id),'invalidated') ON CONFLICT(passage_key) DO UPDATE SET revision_hash='invalidated';
INSERT INTO passage_vector_sources_g1(passage_key,revision_hash) VALUES(json_array(new.doc_anchor,new.passage_id),'invalidated') ON CONFLICT(passage_key) DO UPDATE SET revision_hash='invalidated'; INSERT INTO embedding_meta_g1(key,value) VALUES('vector_invalidation_epoch','1')
    ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1;
    INSERT INTO embedding_meta_g1(key,value) SELECT 'vector_invalidation_quarantined','1' WHERE EXISTS(SELECT 1 FROM sqlite_master WHERE name='passage_vectors_g1') AND NOT EXISTS(SELECT 1 FROM pragma_table_info('cat_cafe_vector_ready_g1_passages','temp'))
    ON CONFLICT(key) DO UPDATE SET value='1'; END;

CREATE TRIGGER vector_g1_document_DELETE AFTER DELETE ON evidence_docs
        WHEN EXISTS(SELECT 1 FROM sqlite_master WHERE name='evidence_vectors_g1') BEGIN
        INSERT INTO document_vector_sources_g1(anchor,source_hash,revision_hash) VALUES(old.anchor,'','invalidated') ON CONFLICT(anchor) DO UPDATE SET source_hash='',revision_hash='invalidated'; INSERT INTO embedding_meta_g1(key,value) VALUES('vector_invalidation_epoch','1')
    ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1;
    INSERT INTO embedding_meta_g1(key,value) SELECT 'vector_invalidation_quarantined','1' WHERE EXISTS(SELECT 1 FROM sqlite_master WHERE name='evidence_vectors_g1') AND NOT EXISTS(SELECT 1 FROM pragma_table_info('cat_cafe_vector_ready_g1_documents','temp'))
    ON CONFLICT(key) DO UPDATE SET value='1'; END;

CREATE TRIGGER vector_g1_passage_DELETE AFTER DELETE ON evidence_passages
        WHEN EXISTS(SELECT 1 FROM sqlite_master WHERE name='passage_vectors_g1')  BEGIN
        INSERT INTO passage_vector_sources_g1(passage_key,revision_hash) VALUES(json_array(old.doc_anchor,old.passage_id),'invalidated') ON CONFLICT(passage_key) DO UPDATE SET revision_hash='invalidated'; INSERT INTO embedding_meta_g1(key,value) VALUES('vector_invalidation_epoch','1')
    ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1;
    INSERT INTO embedding_meta_g1(key,value) SELECT 'vector_invalidation_quarantined','1' WHERE EXISTS(SELECT 1 FROM sqlite_master WHERE name='passage_vectors_g1') AND NOT EXISTS(SELECT 1 FROM pragma_table_info('cat_cafe_vector_ready_g1_passages','temp'))
    ON CONFLICT(key) DO UPDATE SET value='1'; END;

CREATE TRIGGER vector_g1_parent_DELETE AFTER DELETE ON evidence_docs
        WHEN EXISTS(SELECT 1 FROM sqlite_master WHERE name='passage_vectors_g1')  BEGIN
        INSERT INTO passage_vector_sources_g1(passage_key,revision_hash)
        SELECT json_array(doc_anchor,passage_id),'invalidated' FROM evidence_passages WHERE doc_anchor IN (old.anchor)
        ON CONFLICT(passage_key) DO UPDATE SET revision_hash='invalidated';
        INSERT INTO embedding_meta_g1(key,value) VALUES('vector_invalidation_epoch','1')
    ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1;
    INSERT INTO embedding_meta_g1(key,value) SELECT 'vector_invalidation_quarantined','1' WHERE EXISTS(SELECT 1 FROM sqlite_master WHERE name='passage_vectors_g1') AND NOT EXISTS(SELECT 1 FROM pragma_table_info('cat_cafe_vector_ready_g1_passages','temp'))
    ON CONFLICT(key) DO UPDATE SET value='1'; END;

CREATE TRIGGER vector_g1_parent_UPDATE AFTER UPDATE ON evidence_docs
        WHEN EXISTS(SELECT 1 FROM sqlite_master WHERE name='passage_vectors_g1') AND (old.anchor IS NOT new.anchor OR old.kind IS NOT new.kind OR old.status IS NOT new.status OR old.source_path IS NOT new.source_path OR old.pack_id IS NOT new.pack_id OR old.collection_id IS NOT new.collection_id OR old.review_status IS NOT new.review_status OR old.world_id IS NOT new.world_id OR old.scene_id IS NOT new.scene_id OR old.activation IS NOT new.activation OR old.provenance_tier IS NOT new.provenance_tier OR old.provenance_source IS NOT new.provenance_source OR old.generalizable IS NOT new.generalizable) BEGIN
        INSERT INTO passage_vector_sources_g1(passage_key,revision_hash)
        SELECT json_array(doc_anchor,passage_id),'invalidated' FROM evidence_passages WHERE doc_anchor IN (old.anchor,new.anchor)
        ON CONFLICT(passage_key) DO UPDATE SET revision_hash='invalidated';
        INSERT INTO embedding_meta_g1(key,value) VALUES('vector_invalidation_epoch','1')
    ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1;
    INSERT INTO embedding_meta_g1(key,value) SELECT 'vector_invalidation_quarantined','1' WHERE EXISTS(SELECT 1 FROM sqlite_master WHERE name='passage_vectors_g1') AND NOT EXISTS(SELECT 1 FROM pragma_table_info('cat_cafe_vector_ready_g1_passages','temp'))
    ON CONFLICT(key) DO UPDATE SET value='1'; END;

CREATE TRIGGER vector_g1_suppression_INSERT
      AFTER INSERT ON message_recall_index_suppressions
      WHEN EXISTS(SELECT 1 FROM sqlite_master WHERE name IN ('evidence_vectors_g1','passage_vectors_g1')) BEGIN
      INSERT INTO passage_vector_sources_g1(passage_key,revision_hash) VALUES(json_array(new.doc_anchor,new.passage_id),'invalidated') ON CONFLICT(passage_key) DO UPDATE SET revision_hash='invalidated';
      INSERT INTO document_vector_sources_g1(anchor,source_hash,revision_hash) VALUES(new.doc_anchor,'','invalidated') ON CONFLICT(anchor) DO UPDATE SET source_hash='',revision_hash='invalidated';
      INSERT INTO embedding_meta_g1(key,value) VALUES('vector_invalidation_epoch','1')
    ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1;
    INSERT INTO embedding_meta_g1(key,value) SELECT 'vector_invalidation_quarantined','1' WHERE EXISTS(SELECT 1 FROM sqlite_master WHERE name='evidence_vectors_g1') AND NOT EXISTS(SELECT 1 FROM pragma_table_info('cat_cafe_vector_ready_g1_documents','temp'))
    ON CONFLICT(key) DO UPDATE SET value='1'; INSERT INTO embedding_meta_g1(key,value) VALUES('vector_invalidation_epoch','1')
    ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1;
    INSERT INTO embedding_meta_g1(key,value) SELECT 'vector_invalidation_quarantined','1' WHERE EXISTS(SELECT 1 FROM sqlite_master WHERE name='passage_vectors_g1') AND NOT EXISTS(SELECT 1 FROM pragma_table_info('cat_cafe_vector_ready_g1_passages','temp'))
    ON CONFLICT(key) DO UPDATE SET value='1'; END;

CREATE TRIGGER vector_g1_suppression_UPDATE
      AFTER UPDATE ON message_recall_index_suppressions
      WHEN EXISTS(SELECT 1 FROM sqlite_master WHERE name IN ('evidence_vectors_g1','passage_vectors_g1')) BEGIN
      INSERT INTO passage_vector_sources_g1(passage_key,revision_hash) VALUES(json_array(new.doc_anchor,new.passage_id),'invalidated') ON CONFLICT(passage_key) DO UPDATE SET revision_hash='invalidated';
      INSERT INTO document_vector_sources_g1(anchor,source_hash,revision_hash) VALUES(new.doc_anchor,'','invalidated') ON CONFLICT(anchor) DO UPDATE SET source_hash='',revision_hash='invalidated';
      INSERT INTO embedding_meta_g1(key,value) VALUES('vector_invalidation_epoch','1')
    ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1;
    INSERT INTO embedding_meta_g1(key,value) SELECT 'vector_invalidation_quarantined','1' WHERE EXISTS(SELECT 1 FROM sqlite_master WHERE name='evidence_vectors_g1') AND NOT EXISTS(SELECT 1 FROM pragma_table_info('cat_cafe_vector_ready_g1_documents','temp'))
    ON CONFLICT(key) DO UPDATE SET value='1'; INSERT INTO embedding_meta_g1(key,value) VALUES('vector_invalidation_epoch','1')
    ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1;
    INSERT INTO embedding_meta_g1(key,value) SELECT 'vector_invalidation_quarantined','1' WHERE EXISTS(SELECT 1 FROM sqlite_master WHERE name='passage_vectors_g1') AND NOT EXISTS(SELECT 1 FROM pragma_table_info('cat_cafe_vector_ready_g1_passages','temp'))
    ON CONFLICT(key) DO UPDATE SET value='1'; END;

CREATE TABLE memory_direct_read_requests (
  request_key TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  consumer_cat_id TEXT NOT NULL,
  principal_kind TEXT NOT NULL CHECK(principal_kind IN ('invocation','agent_key')),
  thread_id TEXT,
  invocation_id TEXT,
  request_digest TEXT NOT NULL,
  occurred_at INTEGER NOT NULL,
  CHECK((principal_kind='invocation' AND thread_id IS NOT NULL AND invocation_id IS NOT NULL)
    OR (principal_kind='agent_key' AND thread_id IS NULL AND invocation_id IS NULL))
);

CREATE TABLE memory_direct_read_events (
  event_id TEXT PRIMARY KEY,
  request_key TEXT NOT NULL REFERENCES memory_direct_read_requests(request_key),
  resolver_family TEXT NOT NULL CHECK(resolver_family IN ('person_entity','event')),
  source_anchor TEXT NOT NULL,
  source_revision TEXT NOT NULL,
  memory_revision TEXT NOT NULL,
  UNIQUE(request_key,source_anchor,source_revision)
);

CREATE INDEX idx_memory_direct_reads_source
  ON memory_direct_read_events(resolver_family,source_anchor,memory_revision,request_key);

CREATE INDEX idx_memory_direct_reads_owner
  ON memory_direct_read_requests(owner_user_id,occurred_at);

CREATE TRIGGER memory_direct_read_requests_no_update BEFORE UPDATE ON memory_direct_read_requests
  BEGIN SELECT RAISE(ABORT,'memory direct read requests are immutable'); END;

CREATE TRIGGER memory_direct_read_requests_no_delete BEFORE DELETE ON memory_direct_read_requests
  BEGIN SELECT RAISE(ABORT,'memory direct read requests are immutable'); END;

CREATE TRIGGER memory_direct_read_events_no_update BEFORE UPDATE ON memory_direct_read_events
  BEGIN SELECT RAISE(ABORT,'memory direct read events are immutable'); END;

CREATE TRIGGER memory_direct_read_events_no_delete BEFORE DELETE ON memory_direct_read_events
  BEGIN SELECT RAISE(ABORT,'memory direct read events are immutable'); END;

CREATE TRIGGER memory_cue_matter_entries_shape BEFORE INSERT ON memory_cue_events
    WHEN NEW.resolver_family = 'matter'
    BEGIN
      SELECT CASE WHEN EXISTS (
        SELECT 1 FROM json_each(NEW.read_details_json, '$.entries') AS entry
        WHERE json_type(entry.value) IS NOT 'object'
          OR json_type(entry.value, '$.entryId') IS NOT 'text'
          OR length(json_extract(entry.value, '$.entryId')) NOT BETWEEN 1 AND 200
          OR NOT (
            (json_type(entry.value, '$.sourceRevision') IS 'text'
             AND length(json_extract(entry.value, '$.sourceRevision')) BETWEEN 1 AND 200
             AND json_remove(entry.value, '$.entryId', '$.sourceRevision') = '{}')
            OR (json_type(entry.value, '$.entryRevision') IS 'text'
             AND length(json_extract(entry.value, '$.entryRevision')) BETWEEN 1 AND 200
             AND json_remove(entry.value, '$.entryId', '$.entryRevision') = '{}')
          )
      ) THEN RAISE(ABORT, 'invalid matter read details') END;
    END;
`;
