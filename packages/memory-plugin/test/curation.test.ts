import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  curationConfigResultSchema,
  curationStatusResultSchema,
} from '@clowder-ai/plugin-memory-contract/curation';
import Database from 'better-sqlite3';
import type { CurationRuntimeSource } from '../src/curation/history-source.js';
import { createCurationRuntime } from '../src/operations/curation.js';

function fixture(withHistory = true, legacyProjectRoot?: string) {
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
  const reads: Parameters<CurationRuntimeSource['readBatch']>[0][] = [];
  const revoked = new Set<string>();
  const attempts: { content: string; success: boolean }[] = [];
  const prompts: { prompt: string; sessionId?: string }[] = [];
  const embeds: { anchor: string; text: string }[] = [];
  let scheduled = false;
  let occurrence = 0;
  let answer = '# Overview\nRead the first message [sources: m1]';
  const source: CurationRuntimeSource = {
    async describeMember({ catId }) { return { modelLabel: 'Model for ' + catId, curationAvailable: catId === 'codex6-luna' }; },
    async operationsThread() { return 'memory-operations'; },
    async listThreads() { return [thread]; },
    async readThread({ threadId }) { return threadId === thread.id ? thread : null; },
    async hasStatusSource({ threadId, messageId }) { return threadId === thread.id && !revoked.has(messageId); },
    async hasReadableSource({ threadId, messageId }) { return threadId === thread.id && !revoked.has(messageId); },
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
    async encodeCurationDocument(input) { embeds.push(input); return null; },
    async isCurationEmbeddingCurrent() { return false; },
  };
  return {
    db, messages, reads, revoked, attempts, prompts, embeds,
    get now() { return now; },
    advanceClock(hours = 1) { now += hours * 60 * 60_000; },
    createdAt(at: number) { thread.createdAt = at; },
    get writes() { return db.prepare('SELECT count(*) FROM curation_preferences').pluck().get(); },
    set scheduled(value: boolean) { scheduled = value; },
    set answer(value: string) { answer = value; },
    create(overrides: Partial<CurationRuntimeSource> = {}) {
      const runtime = createCurationRuntime({
        storage: { db, async runWrite<T>(work: () => T | Promise<T>) { return work(); } },
        source: { ...source, ...overrides },
        owner: 'fixture-owner',
        legacyProjectRoot,
        defaults: { enabled: false, curatorCatId: 'codex6-luna' },
        async assertCurrent() {},
        now: () => now,
      });
      return {
        dispatch: runtime.dispatch,
        runScheduled(value: unknown, signal = new AbortController().signal) {
          return runtime.runScheduled(value, scheduled ? {
            schedule: { timeZone: 'Asia/Shanghai', contributionId: 'fixture', occurrenceId: String(++occurrence) },
            signal,
          } : undefined);
        },
      };
    },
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
  assert.deepEqual(
    f.db.prepare('SELECT owner_user_id, enabled, started_at, curator_cat_id FROM curation_preferences').get(),
    { owner_user_id: 'fixture-owner', enabled: 1, started_at: f.now, curator_cat_id: null },
  );
});

test('curation reads a legacy preference once and commits future changes only to its own database', async (t) => {
  const project = mkdtempSync(join(tmpdir(), 'legacy-curation-'));
  const directory = join(project, '.cat-cafe');
  const preferences = join(directory, 'user-preferences.json');
  mkdirSync(directory);
  const historical = JSON.stringify({
    memoryCuration: { enabled: true, startedAt: 123, curatorCatId: 'legacy-member' },
    unrelated: { idle: true },
  });
  writeFileSync(preferences, historical, 'utf8');
  const f = fixture(true, project);
  t.after(() => {
    f.db.close();
    rmSync(preferences);
    rmdirSync(directory);
    rmdirSync(project);
  });
  const runtime = f.create();
  const config = { operation: 'curation.config.get', input: {} };
  assert.deepEqual(await runtime.dispatch(config), {
    enabled: true, startedAt: 123, curatorCatId: 'legacy-member',
    modelLabel: 'Model for legacy-member', systemThreadId: 'memory-operations',
  });
  await runtime.dispatch({ operation: 'curation.config.set', input: { enabled: false } });
  assert.deepEqual(await f.create().dispatch(config), {
    enabled: false, startedAt: 123, curatorCatId: 'legacy-member',
    modelLabel: 'Model for legacy-member', systemThreadId: 'memory-operations',
  });
  assert.equal(f.db.prepare('SELECT pending_message_count FROM summary_state').pluck().get(), 8);
  assert.equal(readFileSync(preferences, 'utf8'), historical);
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

for (const outcome of [
  'recall during generation',
  'abort after generation',
  'commit throws',
  'model fails',
  'saved',
  'record fails',
  'embedding fails',
]) {
  test('curation run records final persistence and actual usage: ' + outcome, async (t) => {
    const f = fixture(false);
    t.after(() => f.db.close());
    const occurrence = new AbortController();
    const reported: {
      content: string;
      success: boolean;
      watermark: string | null;
      segmentCount: number;
    }[] = [];
    let published = 0;
    let embeddings = 0;
    const runtime = f.create({
      async invokeNative() {
        if (outcome === 'recall during generation') {
          f.db.exec(
            "INSERT INTO message_recall_index_suppressions VALUES ('thread-A', 'recall', 'committed', 'now', 'm1')",
          );
        }
        if (outcome === 'abort after generation') occurrence.abort(new Error('occurrence canceled'));
        if (outcome === 'commit throws') {
          f.db.exec(
            "CREATE TRIGGER reject_summary BEFORE INSERT ON summary_segments BEGIN SELECT RAISE(ABORT, 'commit unavailable'); END",
          );
        }
        return {
          text: outcome === 'model fails' ? 'Unparseable' : '# Overview\nAccepted change [sources: m1]',
          success: true,
          modelId: 'native-model',
          usage: { inputTokens: 10, outputTokens: 5 },
        };
      },
      async publishAttempt({ content, success }) {
        reported.push({
          content,
          success,
          watermark:
            f.db.prepare<[], string | null>('SELECT last_summarized_message_id FROM summary_state').pluck().get() ??
            null,
          segmentCount: f.db.prepare<[], number>('SELECT count(*) FROM summary_segments').pluck().get() ?? 0,
        });
        if (outcome === 'record fails') throw new Error('record unavailable');
        published++;
      },
      async encodeCurationDocument() {
        embeddings++;
        if (outcome === 'embedding fails') throw new Error('embedding unavailable');
        return null;
      },
    });
    await runtime.dispatch({ operation: 'curation.config.set', input: { enabled: true } });
    f.createdAt(f.now + 1);
    f.advanceClock(6);
    f.scheduled = true;
    const result = runtime.runScheduled({ kind: 'summary-compact' }, occurrence.signal);
    const saved = outcome === 'saved' || outcome === 'record fails' || outcome === 'embedding fails';
    if (outcome === 'abort after generation') await assert.rejects(result, /occurrence canceled/);
    else assert.deepEqual(await result, { processed: saved ? 1 : 0 });

    assert.equal(reported.length, 1);
    assert.match(reported[0].content, /1 个对话，1 条消息。输入 10，输出 5/);
    assert.equal(reported[0].content.includes('本次未提交'), !saved);
    assert.equal(reported[0].success, saved);
    assert.equal(reported[0].watermark, saved ? 'v2:0000000000000001:m1' : null);
    assert.equal(reported[0].segmentCount, saved ? 1 : 0);
    assert.equal(published, outcome === 'record fails' ? 0 : 1);
    assert.equal(embeddings, Number(saved));
  });
}
