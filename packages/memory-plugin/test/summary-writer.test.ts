import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { createMemoryPluginModule } from '../dist/plugin-entrypoint.js';
import { fakeKv, host, manifest, seedEvidenceDatabase } from './host-fixture.js';

test('summary publication commits with the canonical cursor, recall fence, and live append counts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'memory-summary-writer-'));
  const path = join(root, 'evidence.sqlite');
  seedEvidenceDatabase(path);
  const nativeBinding = fileURLToPath(
    new URL(`../dist/native/${process.platform}-${process.arch}-abi${process.versions.modules}.node`, import.meta.url),
  );
  const db = new Database(path, { nativeBinding });
  db.exec(`
    CREATE TABLE summary_state(
      thread_id TEXT PRIMARY KEY,last_summarized_message_id TEXT,pending_input_revision INTEGER DEFAULT 0,
      pending_message_count INTEGER DEFAULT 0,pending_token_count INTEGER DEFAULT 0,pending_signal_flags INTEGER DEFAULT 0,
      carry_over INTEGER DEFAULT 0,summary_type TEXT,last_abstractive_at TEXT,abstractive_token_count INTEGER
    );
    CREATE TABLE summary_segments(id TEXT PRIMARY KEY,thread_id,level,from_message_id,to_message_id,message_count,
      summary,topic_key,topic_label,boundary_reason,boundary_confidence,related_segment_ids,model_id,prompt_version,generated_at);
    CREATE TABLE thread_curation_state(
      owner_user_id,thread_id,session_id,provider_identity,summary_revision,directory_line,
      backfill_cursor,backfill_target,backfill_complete INTEGER DEFAULT 0,backfill_attempt_order INTEGER DEFAULT 0,
      PRIMARY KEY(owner_user_id,thread_id)
    );
    CREATE TABLE message_recall_index_suppressions(doc_anchor TEXT NOT NULL,passage_id TEXT NOT NULL,lease_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('prepared','committed')),prepared_at TEXT NOT NULL,committed_at TEXT,
      PRIMARY KEY(doc_anchor,passage_id,lease_id));
    CREATE TABLE message_recall_index_snapshots(doc_anchor TEXT NOT NULL,passage_id TEXT NOT NULL,passage_content TEXT,passage_speaker TEXT,
      passage_position INTEGER,passage_created_at TEXT,doc_title TEXT,doc_summary TEXT,doc_source_hash TEXT,doc_updated_at TEXT,
      PRIMARY KEY(doc_anchor,passage_id));
    CREATE TABLE entity_mention_pending_docs(doc_anchor TEXT PRIMARY KEY);
    INSERT INTO evidence_docs(anchor,kind,status,title,summary,updated_at)
      VALUES('thread-t','thread','active','Fixture','original','2026-11-30');
    INSERT INTO summary_state(thread_id,pending_message_count,pending_token_count) VALUES('t',1,2);
  `);
  const ports = {
    ...host(fakeKv().port, path, root),
    memoryData: { dataDir: root, eventDbPath: ':memory:', projectIndex: { ownerUserId: 'fixture-owner', docsRoot: root } },
  };
  const active = await createMemoryPluginModule().create(manifest).start(ports);
  try {
    const dispatch = (operation: string, input: unknown) => active.actions['memory.dispatch']({ operation, input });
    const maintenance = (input: unknown) => dispatch('index.summary.maintain', input);
    const input = {
      threadId: 't', cursor: 'm1', now: '2026-11-30', mergedSummary: 'published', totalTokens: 3,
      expectedSummary: 'original', expectedWatermark: null, fence: { preparedCount: 0, committedEpoch: '' },
      pending: { count: 0, tokens: 0 }, processed: { count: 1, tokens: 2 },
      modelId: 'fixture', promptVersion: 'fixture', curationState: null,
      segments: [{
        summary: 'published', topicKey: '', topicLabel: '', boundaryReason: '', boundaryConfidence: 'high',
        fromMessageId: 'm1', toMessageId: 'm1', messageCount: 1,
      }],
      backfill: { expectedCursor: null, cursor: 'm1', complete: true },
    };
    assert.equal(await maintenance({ kind: 'backfill-init', threadId: 't', target: 'm1', complete: false }), true);
    const hostChanges = () => db.prepare('SELECT total_changes()').pluck().get();
    const before = hostChanges();
    const [, written, stale] = await Promise.all([
      dispatch('index.threads.write', { kind: 'delta', threadId: 't', tokens: 4, signals: 2 }),
      dispatch('index.summary.commit', input),
      dispatch('index.summary.commit', input),
    ]);
    assert.deepEqual([written, stale], [{ committed: true }, { committed: false }]);
    assert.equal(hostChanges(), before);
    assert.deepEqual(
      db.prepare('SELECT last_summarized_message_id,pending_message_count,pending_token_count,pending_signal_flags FROM summary_state').get(),
      { last_summarized_message_id: 'm1', pending_message_count: 1, pending_token_count: 4, pending_signal_flags: 2 },
    );
    assert.deepEqual(
      db.prepare('SELECT backfill_cursor,backfill_complete FROM thread_curation_state').get(),
      { backfill_cursor: 'm1', backfill_complete: 1 },
    );
    db.exec("INSERT INTO message_recall_index_suppressions(doc_anchor,passage_id,lease_id,state,prepared_at) VALUES('thread-t','msg-m1','lease','prepared','2026-11-30')");
    assert.deepEqual(await dispatch('index.summary.commit', {
      ...input, expectedSummary: 'published', expectedWatermark: 'm1', cursor: 'm2', backfill: undefined,
    }), { committed: false });
    assert.equal(db.prepare('SELECT count(*) FROM summary_segments').pluck().get(), 1);
  } finally {
    await active.stop({ reason: 'test' });
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});
