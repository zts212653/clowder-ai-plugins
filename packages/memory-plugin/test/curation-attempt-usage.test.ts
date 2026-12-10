import assert from 'node:assert/strict';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { createCurationAttemptLedger } from '../src/curation/attempt-usage.js';
import { memorySqliteBinding } from '../dist/open-memory-storage.js';

test('private Curation usage preserves exact occurrence, owner, source and first report on retry', async () => {
  const db = new Database(':memory:', { nativeBinding: memorySqliteBinding() });
  const storage = { db, runWrite: async <T>(work: () => T | Promise<T>): Promise<T> => work() };
  const ledger = createCurationAttemptLedger(storage, 'owner');
  const input = {
    occurrenceId: 'one',
    sourceThreadId: 'thread',
    usage: { inputTokens: 0, totalTokens: 7 },
    messageCount: 2,
    elapsedMs: 22,
    success: false,
  };
  try {
    const recorded = await ledger(input);
    assert.match(recorded.id, /^[a-f0-9]{64}$/);
    assert.equal(
      recorded.content,
      '记忆整理：1 个对话，2 条消息。输入 0，输出 未知，缓存读取 未知 token；22 ms。本次未提交，待重试。',
    );
    const reloaded = createCurationAttemptLedger(storage, 'owner');
    const replay = await reloaded({ ...input, usage: { inputTokens: 3, outputTokens: 5 }, success: true });
    assert.deepEqual(replay, recorded);
    assert.notEqual((await ledger({ ...input, sourceThreadId: 'elsewhere' })).id, recorded.id);
    assert.notEqual((await createCurationAttemptLedger(storage, 'different')(input)).id, recorded.id);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM curation_attempt_usage').pluck().get(), 3);
    assert.deepEqual(
      db
        .prepare(
          'SELECT owner_user_id,occurrence_id,source_thread_id,total_tokens,success FROM curation_attempt_usage WHERE id=?',
        )
        .get(recorded.id),
      {
        owner_user_id: 'owner',
        occurrence_id: 'one',
        source_thread_id: 'thread',
        total_tokens: 7,
        success: 0,
      },
    );
  } finally {
    db.close();
  }
});
