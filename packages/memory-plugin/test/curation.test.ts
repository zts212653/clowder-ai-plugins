import assert from 'node:assert/strict';
import test from 'node:test';
import {
  type CurationSourcePort,
  type CurationStoredPreference,
  curationConfigResultSchema,
  curationStatusResultSchema,
} from '@clowder-ai/plugin-memory-contract/curation';
import Database from 'better-sqlite3';
import { createCurationRuntime } from '../src/operations/curation.js';

function fixture(withHistory = true) {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE evidence_docs (
      anchor TEXT PRIMARY KEY, kind TEXT, status TEXT, title TEXT, summary TEXT, source_hash TEXT, updated_at TEXT
    );
    CREATE TABLE summary_state (
      thread_id TEXT PRIMARY KEY, last_summarized_message_id TEXT, pending_message_count INTEGER DEFAULT 0,
      pending_token_count INTEGER DEFAULT 0, pending_signal_flags INTEGER DEFAULT 0, carry_over INTEGER DEFAULT 0,
      pending_input_revision INTEGER DEFAULT 0, summary_type TEXT, last_abstractive_at TEXT, abstractive_token_count INTEGER
    );
    CREATE TABLE thread_curation_state (
      owner_user_id TEXT, thread_id TEXT, session_id TEXT, provider_identity TEXT, summary_revision TEXT,
      directory_line TEXT, backfill_target TEXT, backfill_cursor TEXT, backfill_complete INTEGER DEFAULT 0,
      backfill_attempt_order INTEGER DEFAULT 0, PRIMARY KEY (owner_user_id, thread_id)
    );
    CREATE TABLE summary_segments (
      id TEXT, thread_id TEXT, level INTEGER, from_message_id TEXT, to_message_id TEXT, message_count INTEGER,
      summary TEXT, topic_key TEXT, topic_label TEXT, boundary_reason TEXT, boundary_confidence TEXT,
      related_segment_ids TEXT, model_id TEXT, prompt_version TEXT, generated_at TEXT
    );
    CREATE TABLE message_recall_index_suppressions (
      doc_anchor TEXT, lease_id TEXT, state TEXT, committed_at TEXT, passage_id TEXT
    );
  `);
  if (withHistory) db.exec(`
    INSERT INTO evidence_docs VALUES ('thread-A', 'thread', 'active', 'Thread A', 'Existing text', NULL, NULL);
    INSERT INTO summary_state (thread_id,last_summarized_message_id,pending_message_count,pending_token_count)
      VALUES ('A','old-watermark',8,20);
  `);
  let now = Date.UTC(2026, 0, 2, 16);
  const thread = { id: 'A', title: 'Thread A', createdAt: now - 86_400_000 };
  const cursor = (id: 'm1' | 'm2') => 'v2:000000000000000' + id[1] + ':' + id;
  const messages: ('m1' | 'm2')[] = ['m1'];
  const reads: Parameters<CurationSourcePort['readBatch']>[0][] = [];
  const revoked = new Set<string>();
  const attempts: { content: string; success: boolean }[] = [];
  const prompts: { prompt: string; sessionId?: string }[] = [];
  const embeds: { anchor: string; text: string }[] = [];
  let stored: CurationStoredPreference | undefined;
  let scheduled = false;
  let answer = '# Overview\nRead the first message [sources: m1]';
  let calls = 0;
  const source: CurationSourcePort = {
    async readPreference() { return { stored, defaultCuratorCatId: 'codex6-luna', defaultEnabled: false }; },
    async writePreference(value) { stored = value; calls++; },
    async describeMember({ catId }) { return { modelLabel: 'Model for ' + catId, curationAvailable: catId === 'codex6-luna' }; },
    async operationsThread() { return 'memory-operations'; },
    async listThreads() { return [thread]; },
    async readThread({ threadId }) { return threadId === thread.id ? thread : null; },
    async hasStatusSource({ threadId, messageId }) { return threadId === thread.id && !revoked.has(messageId); },
    async hasReadableSource({ threadId, messageId }) { return threadId === thread.id && !revoked.has(messageId); },
    async scheduleScope() {
      if (!scheduled) throw new Error('schedule_required');
      return { timeZone: 'Asia/Shanghai' };
    },
    async latestCursor() { return cursor(messages.at(-1)!); },
    async canonicalizeCursor({ cursor: current }) { return current === 'old-watermark' ? null : current; },
    async lastActivity() { return now - 20 * 60_000; },
    async readBatch(read) {
      reads.push(read);
      const { after, until } = read;
      const ids = messages.filter((id) => (!after || cursor(id) > after) && (!until || cursor(id) <= until));
      return {
        messages: ids.filter((id) => !revoked.has(id)).map((id) => ({
          id, heading: '[message ' + id + ']', parts: [{ heading: '[Body author user]', text: id + ' body' }],
        })),
        scannedMessages: ids.map((id) => ({ id, cursor: cursor(id), tokenCount: 4 })),
        scanIncomplete: false,
      };
    },
    async resolveProvider() { return { identity: 'native:id', modelId: 'native-model' }; },
    async invokeNative(input) {
      prompts.push(input);
      return { text: answer, success: true, modelId: 'native-model', sessionId: 'reusable', usage: { inputTokens: 4, outputTokens: 3 } };
    },
    async publishAttempt(attempt) { attempts.push(attempt); },
    async reEmbed(input) { embeds.push(input); },
  };
  return {
    db, messages, reads, revoked, attempts, prompts, embeds,
    get now() { return now; },
    advanceClock(hours = 1) { now += hours * 60 * 60_000; },
    createdAt(at: number) { thread.createdAt = at; },
    get writes() { return calls; },
    set scheduled(value: boolean) { scheduled = value; },
    set answer(value: string) { answer = value; },
    create: (overrides: Partial<CurationSourcePort> = {}) => createCurationRuntime({
      storage: { db, async runWrite<T>(work: () => T | Promise<T>) { return work(); } },
      source: { ...source, ...overrides },
      owner: 'fixture-owner',
      async assertCurrent() {},
      now: () => now,
    }),
  };
}

test('curation keeps legacy config fields and resets pending work only on first enable', async (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  const runtime = f.create();
  assert.deepEqual(await runtime.dispatch({
    operation: 'curation.config.set', input: { enabled: true, curatorCatId: 'invalid' },
  }), { status: 400, error: 'Unavailable curation member', code: 'CURATION_MEMBER_UNAVAILABLE' });
  assert.equal(f.writes, 0);
  for (const [index, enabled] of [true, false, true].entries()) {
    assert.deepEqual(curationConfigResultSchema.parse(await runtime.dispatch({
      operation: 'curation.config.set', input: { enabled },
    })), {
      enabled, startedAt: f.now, curatorCatId: 'codex6-luna', modelLabel: 'Model for codex6-luna', systemThreadId: 'memory-operations',
    });
    if (index === 0) {
      assert.equal(f.db.prepare('SELECT pending_message_count FROM summary_state').pluck().get(), 0);
      f.db.exec("UPDATE summary_state SET pending_message_count=2 WHERE thread_id='A'");
    }
  }
  assert.equal(f.db.prepare('SELECT pending_message_count FROM summary_state').pluck().get(), 2);
  assert.equal(f.db.prepare('SELECT summary FROM evidence_docs').pluck().get(), 'Existing text');
});

test('curation authenticates scheduled work, resumes historical coverage, and requires live exact source proof', async (t) => {
  const f = fixture();
  t.after(() => f.db.close());
  const runtime = f.create();
  await runtime.dispatch({ operation: 'curation.config.set', input: { enabled: true } });
  await assert.rejects(runtime.runScheduled({ kind: 'thread-overview-backfill' }), /schedule_required/);
  f.scheduled = true;
  const firstEnabledAt = f.now;
  assert.deepEqual(await runtime.runScheduled({ kind: 'thread-overview-backfill' }), { processed: 1 });
  assert.equal(f.db.prepare('SELECT backfill_complete FROM thread_curation_state').pluck().get(), 1);
  assert.equal(f.db.prepare('SELECT last_summarized_message_id FROM summary_state').pluck().get(), 'v2:0000000000000001:m1');
  assert.match(f.prompts[0].prompt, /Allowed source IDs: m1$/);
  assert.equal(f.attempts[0].success, true);
  assert.deepEqual([...f.reads], [{ threadId: 'A', after: null, limit: 200, until: 'v2:0000000000000001:m1' }]);
  assert.match(f.attempts[0].content, /输入 4，输出 3/);
  const status = () => runtime.dispatch({ operation: 'curation.status', input: {} }).then((value) => curationStatusResultSchema.parse(value));
  assert.equal((await status()).entries[0].summary, 'Read the first message （来源：A#m1）');
  f.revoked.add('m1');
  assert.deepEqual((await status()).entries, []);

  f.advanceClock();
  f.messages.push('m2');
  f.db.exec("UPDATE summary_state SET pending_message_count=1, pending_signal_flags=1 WHERE thread_id='A'");
  f.answer = '# Overview\nInvalid claim [sources: outside]';
  assert.deepEqual(await runtime.runScheduled({ kind: 'summary-compact' }), { processed: 0 });
  assert.equal(f.db.prepare('SELECT last_summarized_message_id FROM summary_state').pluck().get(), 'v2:0000000000000001:m1');
  assert.equal(f.prompts[1].sessionId, undefined);
  assert.equal(f.prompts[1].prompt.includes('Read the first message'), false);
  assert.equal(f.attempts.at(-1)?.success, false);

  f.answer = '# Updated\nSecond message [sources: m2]';
  assert.deepEqual(await runtime.runScheduled({ kind: 'summary-compact' }), { processed: 1 });
  assert.equal(f.db.prepare('SELECT last_summarized_message_id FROM summary_state').pluck().get(), 'v2:0000000000000002:m2');
  assert.deepEqual((await status()).entries.map(({ summary }) => summary), ['Second message （来源：A#m2）']);
  assert.equal(f.reads.slice(1).every((read) => read.startedAt === firstEnabledAt && read.until === undefined), true);
  assert.deepEqual(f.embeds, [{ anchor: 'thread-A', text: 'Thread A Second message （来源：A#m2）' }]);
});

test('curation reactivation registers a new active thread without paging pre-enable history', async (t) => {
  const f = fixture(false);
  t.after(() => f.db.close());
  let runtime = f.create();
  await runtime.dispatch({ operation: 'curation.config.set', input: { enabled: true } });
  const baseline = f.now;
  await runtime.dispatch({ operation: 'curation.config.set', input: { enabled: false } });
  f.createdAt(baseline + 1);
  f.advanceClock(6);
  f.scheduled = true;
  runtime = f.create();
  assert.deepEqual(await runtime.runScheduled({ kind: 'summary-compact' }), { processed: 0 });
  assert.deepEqual([...f.reads], []);
  const setting = curationConfigResultSchema.parse(await runtime.dispatch({
    operation: 'curation.config.set', input: { enabled: true },
  }));
  assert.equal(setting.startedAt, baseline);
  assert.deepEqual(await runtime.runScheduled({ kind: 'summary-compact' }), { processed: 1 });
  assert.equal(f.db.prepare('SELECT last_summarized_message_id FROM summary_state').pluck().get(), 'v2:0000000000000001:m1');
  assert.equal(f.db.prepare('SELECT backfill_complete FROM thread_curation_state').pluck().get(), 1);
  assert.equal(f.db.prepare('SELECT title FROM evidence_docs').pluck().get(), 'Thread A');
  assert.ok(f.reads.length > 0);
  assert.equal(f.reads.every((read) => read.startedAt === baseline && read.until === undefined), true);

  f.messages.push('m2');
  f.answer = '# Updated\nSecond message [sources: m2]';
  f.advanceClock(24);
  assert.deepEqual(await runtime.runScheduled({ kind: 'summary-compact' }), { processed: 1 });
  assert.equal(f.db.prepare('SELECT last_summarized_message_id FROM summary_state').pluck().get(), 'v2:0000000000000002:m2');
  assert.deepEqual(await runtime.runScheduled({ kind: 'summary-compact' }), { processed: 0 });
});

test('curation resumes at the next live subject after a whole occurrence is aborted', async (t) => {
  const f = fixture(false);
  t.after(() => f.db.close());
  const threads = [
    { id: 'A', title: 'Thread A', createdAt: f.now + 1 },
    { id: 'B', title: 'Thread B', createdAt: f.now + 2 },
  ];
  const attempted: string[] = [];
  const first = new AbortController();
  const coordinate = (threadId: string) => 'v2:0000000000000001:m' + threadId;
  const runtime = f.create({
    async listThreads() { return threads; },
    async readThread({ threadId }) { return threads.find(({ id }) => id === threadId) ?? null; },
    async latestCursor({ threadId }) { return coordinate(threadId); },
    async hasReadableSource() { return true; },
    async readBatch({ threadId, after }) {
      if (after === coordinate(threadId)) return { messages: [], scannedMessages: [], scanIncomplete: false };
      return {
        messages: [{ id: 'm' + threadId, heading: 'Message', parts: [{ heading: 'Body', text: threadId }] }],
        scannedMessages: [{ id: 'm' + threadId, cursor: coordinate(threadId), tokenCount: 2 }],
        scanIncomplete: false,
      };
    },
    async invokeNative({ threadId }) {
      attempted.push(threadId);
      if (attempted.length === 1) first.abort(new Error('occurrence ended'));
      return { success: true, text: 'Summary [sources: m' + threadId + ']', modelId: 'native-model' };
    },
  });
  await runtime.dispatch({ operation: 'curation.config.set', input: { enabled: true } });
  f.advanceClock(6);
  f.scheduled = true;
  await assert.rejects(runtime.runScheduled({ kind: 'summary-compact' }, first.signal), /occurrence ended/);
  assert.deepEqual([...attempted], ['A']);
  assert.deepEqual(await runtime.runScheduled({ kind: 'summary-compact' }), { processed: 2 });
  assert.deepEqual(attempted, ['A', 'B', 'A']);
});
