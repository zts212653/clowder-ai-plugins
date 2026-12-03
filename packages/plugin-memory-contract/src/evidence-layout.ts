interface EvidenceLayoutReader {
  prepare(sql: string): { get(...args: unknown[]): unknown; all(...args: unknown[]): unknown[] };
}

export const MEMORY_EVIDENCE_LAYOUT_VERSION = 84;

// Canonical writer/reader columns emitted by the V84 migrations.
const requiredColumns = {
  anchor_recall_metrics: 'anchor,consumed_count_30d,exposure_count_30d,last_consumed_at,dormancy_days,updated_at',
  doc_aliases: 'alias_norm,alias,doc_anchor,source,authority_tier,created_at',
  edges: 'from_anchor,to_anchor,relation,from_collection_id,to_collection_id,edge_sensitivity,provenance,created_at,traversal_count,last_traversed_at',
  embedding_meta: 'key,value',
  entity_aliases: 'entity_id,alias,alias_norm,provenance_json,created_at,updated_at',
  entity_memory_forget_tombstones: 'entity_id,owner_user_id,forgotten_at',
  entity_memory_owner_action_evidence: 'owner_user_id,entity_id,request_id,action,result_revision,result_status,applied_at',
  entity_mention_pending_docs: 'doc_anchor',
  entity_mentions: 'entity_id,doc_anchor,passage_id,surface,surface_norm,source,provenance_json,created_at',
  entity_registry: 'entity_id,entity_type,canonical_name,provenance_json,created_at,updated_at,stance,visibility_scope,status',
  entity_revision_events: 'revision_id,entity_id,operation,before_json,after_json,source,actor_id,proposal_id,reason,created_at',
  evidence_docs: 'anchor,kind,status,title,summary,keywords,source_path,source_hash,superseded_by,materialized_from,updated_at,pack_id,provenance_tier,provenance_source,generalizable,authority,activation,verified_at,source_ids,summary_of_anchor,compression_rationale,contradicts,invalid_at,review_cycle_days,world_id,scene_id,collection_id,review_status,first_indexed_at,drill_down_json',
  evidence_fts: 'title,summary,keywords',
  evidence_passages: 'id,doc_anchor,passage_id,content,speaker,position,created_at',
  global_ctr_baseline: 'doc_kind,mean_ctr,sample_count,updated_at',
  index_state: 'id,project_path,status,fingerprint,last_scan_at,snoozed_until,docs_indexed,docs_total,error_message,summary_json,created_at,updated_at',
  lifecycle_traces: 'trace_id,kind,category,source_family,recall_id,thread_id,target_anchor,query_text,claim_kind,check_source,verdict,payload_json,observed_at,created_at,source_event_id',
  memory_cue_events: 'event_id,idempotency_key,cue_id,opportunity_id,owner_user_id,thread_id,invocation_id,consumer_cat_id,resolver_family,source_anchor,source_revision,axis,consumption_outcome,invalidation_reason,catalog_version,resolver_version,occurred_at,created_at,read_origin,read_details_json',
  memory_matter_entries: 'entry_id,matter_id,source_key,source_json,status,superseded_by,created_at,summary,summary_author_json',
  memory_matter_forget_fences: 'owner_user_id,matter_id,forgotten_at',
  memory_matter_requests: 'owner_user_id,actor_key,request_id,fingerprint,matter_id,result_json',
  memory_matter_search: 'text',
  memory_matters: 'matter_id,owner_user_id,title,description,revision,status,created_at,updated_at,description_author_json,description_entry_id,access_guards_json',
  message_recall_index_snapshots: 'doc_anchor,passage_id,passage_content,passage_speaker,passage_position,passage_created_at,doc_title,doc_summary,doc_source_hash,doc_updated_at',
  message_recall_index_suppressions: 'doc_anchor,passage_id,lease_id,state,prepared_at,committed_at',
  message_search_answer_publications: 'publication_ref,schema_version,operation_key,owner_user_id,producer_key,producer_cat_id,invocation_id,target_thread_id,request_digest,created_at,state,response_json,response_digest,bound_message_id,block_id,recovery_order,failure_code',
  passage_fts: 'content',
  profile_memory_owner_action_evidence: 'owner_user_id,memory_id,request_id,action,command_digest,expected_revision,target_revision,result_revision,prepared_at,applied_at',
  profile_read_events: 'event_id,owner_user_id,consumer_cat_id,memory_id,source_revision,principal_kind,thread_id,invocation_id,occurred_at',
  recall_events: 'recall_id,cat_id,invocation_id,tool_name,query,mode,scope,candidates_json,result_count,consumed_json,reformulated,fell_back_to_grep,abandoned,next_graph_resolve_after_read,token_cost,timestamp,shadow_ranking_json,result_set_id,attribution_clarity,thread_id,result_status,source,push_surface,presented,inspected,outcome,source_event_id,expansion_funnel_json',
  summary_segments: 'id,thread_id,level,from_message_id,to_message_id,message_count,summary,topic_key,topic_label,boundary_reason,boundary_confidence,related_segment_ids,candidates,supersedes_segment_ids,model_id,prompt_version,generated_at',
  summary_state: 'thread_id,last_summarized_message_id,pending_message_count,pending_token_count,pending_signal_flags,carry_over,summary_type,last_abstractive_at,abstractive_token_count,pending_input_revision',
  task_trajectories: 'trajectory_id,invocation_id,thread_id,cat_id,task_context,search_event_ids_json,files_read_json,files_modified_json,output_verified,output_verified_signals_json,total_token_cost,duration,created_at,updated_at',
  taste_memory_lifecycle: 'owner_user_id,source_path,memory_id,status,projected_revision,last_request_id,updated_at',
  taste_memory_owner_action_evidence: 'owner_user_id,source_path,memory_id,request_id,action,command_digest,expected_revision,target_revision,result_status,previous_row_exists,previous_status,previous_revision,prepared_at,applied_at',
  taste_takeaway_candidates: 'owner_user_id,source_path,based_on_revision,candidate_revision,takeaway,status,source_ref,created_at,decided_at',
  thread_curation_state: 'owner_user_id,thread_id,session_id,provider_identity,summary_revision,directory_line,backfill_cursor,backfill_target,backfill_complete,backfill_attempt_order',
  transcript_backfill_files: 'file_path,fingerprint',
  vector_generations: 'id,fingerprint,state',
};

/** Some later layouts keep the legacy description role beside the canonical author. */
export function hasMatterDescriptionRole(db: EvidenceLayoutReader): boolean {
  const role = db.prepare("SELECT [notnull] AS required FROM pragma_table_info('memory_matters') WHERE name = 'description_author_role'").get() as
    | { required: number }
    | undefined;
  if (role?.required) throw new Error('Memory cannot clear a required matter description author role');
  return role !== undefined;
}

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
  hasMatterDescriptionRole(db);
  if (version === MEMORY_EVIDENCE_LAYOUT_VERSION) return;

  for (const [table, shape] of Object.entries(requiredColumns)) {
    if (role === 'host' && table !== 'evidence_docs' && !table.startsWith('memory_matter')) continue;
    const required = shape.split(',');
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as {
      name: string; notnull: number; dflt_value: string | null;
    }[];
    if (required.some((name) => !columns.some((column) => column.name === name)) ||
      columns.some(({ name, notnull, dflt_value }) => !required.includes(name) && notnull && dflt_value == null)) {
      throw new Error(`Memory ${role} cannot write ${table} in schema ${version}: incompatible evidence layout`);
    }
  }
  // These statements also validate the write triggers when the source exposes a compatibility view.
  db.prepare(`INSERT OR IGNORE INTO entity_mentions (${requiredColumns.entity_mentions}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  db.prepare('DELETE FROM entity_mentions WHERE doc_anchor = ?');
}
