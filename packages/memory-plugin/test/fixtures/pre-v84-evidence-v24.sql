-- Former Host Memory V24 migration checkpoint. Data seeds are supplied by the owning tests.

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
, pack_id TEXT, provenance_tier TEXT, provenance_source TEXT, generalizable INTEGER DEFAULT NULL, authority TEXT DEFAULT 'observed', activation TEXT DEFAULT 'query', verified_at TEXT, source_ids TEXT, summary_of_anchor TEXT, compression_rationale TEXT, contradicts TEXT, invalid_at TEXT, review_cycle_days INTEGER, world_id TEXT, scene_id TEXT, collection_id TEXT, review_status TEXT, first_indexed_at INTEGER NOT NULL DEFAULT 0);

CREATE VIRTUAL TABLE evidence_fts USING fts5(
  title, summary, keywords,
  content=evidence_docs, content_rowid=rowid
);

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
);

CREATE TABLE task_run_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  subject_key TEXT NOT NULL,
  outcome TEXT NOT NULL,
  signal_summary TEXT,
  duration_ms INTEGER NOT NULL,
  started_at TEXT NOT NULL
, assigned_cat_id TEXT, error_summary TEXT);

CREATE INDEX idx_run_ledger_task ON task_run_ledger(task_id);

CREATE INDEX idx_run_ledger_subject ON task_run_ledger(subject_key);

CREATE INDEX idx_evidence_docs_pack ON evidence_docs(pack_id);

CREATE TABLE dynamic_task_defs (
  id TEXT PRIMARY KEY,
  template_id TEXT NOT NULL,
  trigger_json TEXT NOT NULL,
  params_json TEXT NOT NULL,
  display_json TEXT NOT NULL,
  delivery_thread_id TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE scheduler_global_control (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        enabled INTEGER NOT NULL DEFAULT 1,
        reason TEXT,
        updated_by TEXT NOT NULL DEFAULT 'system',
        updated_at TEXT NOT NULL
      );

CREATE TABLE scheduler_task_overrides (
        task_id TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 1,
        updated_by TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

CREATE TABLE scheduler_emissions (
        emission_id TEXT PRIMARY KEY,
        origin_task_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        suppression_until TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

CREATE INDEX idx_emissions_thread
        ON scheduler_emissions(thread_id, suppression_until);

CREATE TABLE pack_template_defs (
        template_id TEXT PRIMARY KEY,
        pack_id TEXT NOT NULL,
        label TEXT NOT NULL,
        description TEXT NOT NULL,
        category TEXT NOT NULL,
        subject_kind TEXT NOT NULL,
        default_trigger_json TEXT NOT NULL,
        param_schema_json TEXT NOT NULL,
        builtin_template_ref TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

CREATE INDEX idx_pack_templates_pack
        ON pack_template_defs(pack_id);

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
);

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
        , shadow_ranking_json TEXT, result_set_id TEXT, attribution_clarity TEXT);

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
        );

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

CREATE TABLE entity_mentions (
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

CREATE INDEX idx_entity_mentions_entity ON entity_mentions(entity_id);

CREATE INDEX idx_entity_mentions_doc ON entity_mentions(doc_anchor);

INSERT INTO schema_version (version, applied_at) VALUES
  (1, '2026-01-01T00:00:00.000Z'),
  (2, '2026-01-01T00:00:00.000Z'),
  (3, '2026-01-01T00:00:00.000Z'),
  (4, '2026-01-01T00:00:00.000Z'),
  (5, '2026-01-01T00:00:00.000Z'),
  (6, '2026-01-01T00:00:00.000Z'),
  (7, '2026-01-01T00:00:00.000Z'),
  (8, '2026-01-01T00:00:00.000Z'),
  (9, '2026-01-01T00:00:00.000Z'),
  (10, '2026-01-01T00:00:00.000Z'),
  (11, '2026-01-01T00:00:00.000Z'),
  (12, '2026-01-01T00:00:00.000Z'),
  (13, '2026-01-01T00:00:00.000Z'),
  (14, '2026-01-01T00:00:00.000Z'),
  (15, '2026-01-01T00:00:00.000Z'),
  (16, '2026-01-01T00:00:00.000Z'),
  (17, '2026-01-01T00:00:00.000Z'),
  (18, '2026-01-01T00:00:00.000Z'),
  (19, '2026-01-01T00:00:00.000Z'),
  (20, '2026-01-01T00:00:00.000Z'),
  (21, '2026-01-01T00:00:00.000Z'),
  (22, '2026-01-01T00:00:00.000Z'),
  (23, '2026-01-01T00:00:00.000Z'),
  (24, '2026-01-01T00:00:00.000Z');
