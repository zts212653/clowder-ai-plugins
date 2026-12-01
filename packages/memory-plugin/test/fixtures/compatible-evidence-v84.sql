-- V84 schema-only fixture. No records or production data.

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

CREATE TABLE anchor_recall_metrics (
          anchor TEXT PRIMARY KEY,
          consumed_count_30d INTEGER NOT NULL DEFAULT 0,
          exposure_count_30d INTEGER NOT NULL DEFAULT 0,
          last_consumed_at TEXT,
          dormancy_days INTEGER,
          updated_at TEXT NOT NULL
        );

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

CREATE VIRTUAL TABLE evidence_fts USING fts5(
  title, summary, keywords,
  content=evidence_docs, content_rowid=rowid
);

CREATE TABLE doc_aliases (
          alias_norm TEXT NOT NULL,
          alias TEXT NOT NULL,
          doc_anchor TEXT NOT NULL,
          source TEXT NOT NULL,
          authority_tier TEXT NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY (alias_norm, doc_anchor)
        );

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

CREATE TABLE message_recall_index_suppressions (
        doc_anchor TEXT NOT NULL,
        passage_id TEXT NOT NULL,
        lease_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('prepared', 'committed')),
        prepared_at TEXT NOT NULL,
        committed_at TEXT,
        PRIMARY KEY (doc_anchor, passage_id, lease_id)
      );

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

CREATE TABLE entity_mention_rows (
        generation INTEGER NOT NULL, entity_id TEXT NOT NULL, doc_anchor TEXT NOT NULL,
        passage_id TEXT NOT NULL DEFAULT '', surface TEXT NOT NULL, surface_norm TEXT NOT NULL,
        source TEXT NOT NULL, provenance_json TEXT NOT NULL, created_at TEXT NOT NULL,
        PRIMARY KEY (generation, entity_id, doc_anchor, passage_id, surface_norm),
        FOREIGN KEY (doc_anchor) REFERENCES evidence_docs(anchor) ON DELETE CASCADE
      );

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

CREATE TABLE thread_curation_state (
        owner_user_id TEXT NOT NULL, thread_id TEXT NOT NULL,
        session_id TEXT, provider_identity TEXT NOT NULL,
        summary_revision TEXT NOT NULL, directory_line TEXT NOT NULL,
        backfill_cursor TEXT, backfill_target TEXT, backfill_complete INTEGER NOT NULL DEFAULT 1, backfill_attempt_order INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(owner_user_id, thread_id)
      );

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

CREATE VIRTUAL TABLE memory_matter_search USING fts5(
  text, content=memory_matter_source_text, content_rowid=rowid, tokenize='trigram'
);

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

CREATE TABLE vector_generations(id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('building','ready')));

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
CREATE TRIGGER entity_mentions_delete INSTEAD OF DELETE ON entity_mentions BEGIN
      DELETE FROM entity_mentions_legacy WHERE entity_id = OLD.entity_id AND doc_anchor = OLD.doc_anchor AND passage_id = OLD.passage_id AND surface_norm = OLD.surface_norm;
      DELETE FROM entity_mention_rows WHERE entity_id = OLD.entity_id AND doc_anchor = OLD.doc_anchor AND passage_id = OLD.passage_id AND surface_norm = OLD.surface_norm
        AND generation = (SELECT MAX(COALESCE((SELECT generation FROM entity_mention_entity_heads WHERE entity_id = OLD.entity_id), 0), COALESCE((SELECT generation FROM entity_mention_doc_heads WHERE doc_anchor = OLD.doc_anchor), 0)));
    END;
CREATE TRIGGER entity_mentions_insert INSTEAD OF INSERT ON entity_mentions BEGIN
      SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM entity_registry WHERE entity_id = NEW.entity_id) THEN RAISE(ABORT, 'FOREIGN KEY constraint failed') END;
      INSERT OR IGNORE INTO entity_mentions_legacy (entity_id, doc_anchor, passage_id, surface, surface_norm, source, provenance_json, created_at) SELECT NEW.entity_id, NEW.doc_anchor, NEW.passage_id, NEW.surface, NEW.surface_norm, NEW.source, NEW.provenance_json, NEW.created_at WHERE (SELECT MAX(COALESCE((SELECT generation FROM entity_mention_entity_heads WHERE entity_id = NEW.entity_id), 0), COALESCE((SELECT generation FROM entity_mention_doc_heads WHERE doc_anchor = NEW.doc_anchor), 0))) = 0;
      INSERT OR IGNORE INTO entity_mention_rows (generation, entity_id, doc_anchor, passage_id, surface, surface_norm, source, provenance_json, created_at) SELECT (SELECT MAX(COALESCE((SELECT generation FROM entity_mention_entity_heads WHERE entity_id = NEW.entity_id), 0), COALESCE((SELECT generation FROM entity_mention_doc_heads WHERE doc_anchor = NEW.doc_anchor), 0))), NEW.entity_id, NEW.doc_anchor, NEW.passage_id, NEW.surface, NEW.surface_norm, NEW.source, NEW.provenance_json, NEW.created_at WHERE (SELECT MAX(COALESCE((SELECT generation FROM entity_mention_entity_heads WHERE entity_id = NEW.entity_id), 0), COALESCE((SELECT generation FROM entity_mention_doc_heads WHERE doc_anchor = NEW.doc_anchor), 0))) > 0;
    END;
