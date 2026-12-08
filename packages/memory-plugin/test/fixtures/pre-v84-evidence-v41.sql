-- Former Host Memory V41 migration checkpoint. Data seeds are supplied by the owning tests.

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
);

CREATE TABLE task_run_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  subject_key TEXT NOT NULL,
  outcome TEXT NOT NULL,
  signal_summary TEXT,
  duration_ms INTEGER NOT NULL,
  started_at TEXT NOT NULL
, assigned_cat_id TEXT, error_summary TEXT, scheduled_at TEXT, fired_at TEXT, lateness_ms INTEGER, missed_slots INTEGER, trigger_kind TEXT, misfire_policy TEXT);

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
, entrusted_work_reevaluation_json TEXT);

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

CREATE TABLE schedule_mutation_proposals (
        proposal_id TEXT PRIMARY KEY,
        owner_user_id TEXT NOT NULL,
        requester_cat_id TEXT NOT NULL,
        mutation_kind TEXT NOT NULL CHECK (mutation_kind IN ('create', 'delete')),
        mutation_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'applying', 'approved', 'rejected')),
        publication_json TEXT NOT NULL,
        effect_checkpoint_json TEXT,
        created_at INTEGER NOT NULL,
        claimed_at INTEGER,
        approved_at INTEGER,
        approved_by TEXT,
        rejected_at INTEGER,
        rejected_by TEXT,
        rejection_reason TEXT
      );

CREATE INDEX idx_schedule_mutation_proposals_owner_status
        ON schedule_mutation_proposals(owner_user_id, status, created_at);

CREATE TABLE schedule_mutation_audit (
        audit_id TEXT PRIMARY KEY,
        owner_user_id TEXT NOT NULL,
        actor_kind TEXT NOT NULL CHECK (actor_kind IN ('cvo', 'cat')),
        actor_id TEXT NOT NULL,
        action TEXT NOT NULL CHECK (action IN ('create', 'pause', 'resume', 'delete')),
        task_id TEXT NOT NULL,
        detail_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

CREATE INDEX idx_schedule_mutation_audit_owner_time
        ON schedule_mutation_audit(owner_user_id, created_at);

CREATE TRIGGER schedule_mutation_audit_no_update
      BEFORE UPDATE ON schedule_mutation_audit
      BEGIN
        SELECT RAISE(ABORT, 'schedule mutation audit is append-only');
      END;

CREATE TRIGGER schedule_mutation_audit_no_delete
      BEFORE DELETE ON schedule_mutation_audit
      BEGIN
        SELECT RAISE(ABORT, 'schedule mutation audit is append-only');
      END;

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

CREATE TABLE "memory_cue_events" (
          event_id TEXT PRIMARY KEY,
          idempotency_key TEXT NOT NULL UNIQUE,
          cue_id TEXT NOT NULL,
          opportunity_id TEXT NOT NULL,
          owner_user_id TEXT NOT NULL,
          thread_id TEXT NOT NULL,
          invocation_id TEXT NOT NULL,
          resolver_family TEXT NOT NULL CHECK (
            resolver_family IN ('person_entity', 'operational_precedent', 'taste', 'profile', 'event', 'project_knowledge')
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
          CHECK (
            (axis = 'consumption' AND consumption_outcome IS NOT NULL AND invalidation_reason IS NULL)
            OR
            (axis = 'invalidation' AND invalidation_reason IS NOT NULL AND consumption_outcome IS NULL)
          )
        );

CREATE INDEX idx_memory_cue_events_cue_scope
          ON memory_cue_events(owner_user_id, cue_id, occurred_at);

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
  (24, '2026-01-01T00:00:00.000Z'),
  (25, '2026-01-01T00:00:00.000Z'),
  (26, '2026-01-01T00:00:00.000Z'),
  (27, '2026-01-01T00:00:00.000Z'),
  (28, '2026-01-01T00:00:00.000Z'),
  (29, '2026-01-01T00:00:00.000Z'),
  (30, '2026-01-01T00:00:00.000Z'),
  (31, '2026-01-01T00:00:00.000Z'),
  (32, '2026-01-01T00:00:00.000Z'),
  (33, '2026-01-01T00:00:00.000Z'),
  (34, '2026-01-01T00:00:00.000Z'),
  (35, '2026-01-01T00:00:00.000Z'),
  (36, '2026-01-01T00:00:00.000Z'),
  (37, '2026-01-01T00:00:00.000Z'),
  (38, '2026-01-01T00:00:00.000Z'),
  (39, '2026-01-01T00:00:00.000Z'),
  (40, '2026-01-01T00:00:00.000Z'),
  (41, '2026-01-01T00:00:00.000Z');
