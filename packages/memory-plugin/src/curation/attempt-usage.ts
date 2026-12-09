import { createHash } from 'node:crypto';
import type { CurationNativeUsage } from '@clowder-ai/plugin-memory-contract/curation';
import type { openMemoryStorage } from '../open-memory-storage.js';

interface CurationAttempt {
  occurrenceId: string;
  sourceThreadId: string;
  usage: CurationNativeUsage;
  messageCount: number;
  elapsedMs: number;
  success: boolean;
}

type UsageReceipt = {
  messageCount: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  elapsedMs: number;
  success: 0 | 1;
};

export function createCurationAttemptLedger(
  storage: Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'runWrite'>,
  ownerUserId: string,
) {
  storage.db.exec(
    'CREATE TABLE IF NOT EXISTS curation_attempt_usage (' +
      'id TEXT PRIMARY KEY, owner_user_id TEXT NOT NULL, occurrence_id TEXT NOT NULL, ' +
      'source_thread_id TEXT NOT NULL, recorded_at INTEGER NOT NULL, message_count INTEGER NOT NULL, ' +
      'input_tokens INTEGER, output_tokens INTEGER, total_tokens INTEGER, cache_read_tokens INTEGER, ' +
      'elapsed_ms INTEGER NOT NULL, success INTEGER NOT NULL)',
  );
  const insert = storage.db.prepare(
    'INSERT OR IGNORE INTO curation_attempt_usage ' +
      '(id, owner_user_id, occurrence_id, source_thread_id, recorded_at, message_count, ' +
      'input_tokens, output_tokens, total_tokens, cache_read_tokens, elapsed_ms, success) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const read = storage.db.prepare<[string], UsageReceipt>(
    'SELECT message_count AS messageCount, input_tokens AS inputTokens, output_tokens AS outputTokens, ' +
      'cache_read_tokens AS cacheReadTokens, elapsed_ms AS elapsedMs, success FROM curation_attempt_usage WHERE id=?',
  );
  return async ({ occurrenceId, sourceThreadId, usage, messageCount, elapsedMs, success }: CurationAttempt) => {
    const id = createHash('sha256')
      .update(JSON.stringify([ownerUserId, occurrenceId, sourceThreadId]))
      .digest('hex');
    return storage.runWrite(() => {
      insert.run(
        id,
        ownerUserId,
        occurrenceId,
        sourceThreadId,
        Date.now(),
        messageCount,
        usage.inputTokens ?? null,
        usage.outputTokens ?? null,
        usage.totalTokens ?? null,
        usage.cacheReadTokens ?? null,
        elapsedMs,
        Number(success),
      );
      const saved = read.get(id)!;
      const content =
        '记忆整理：1 个对话，' +
        saved.messageCount +
        ' 条消息。输入 ' +
        (saved.inputTokens ?? '未知') +
        '，输出 ' +
        (saved.outputTokens ?? '未知') +
        '，缓存读取 ' +
        (saved.cacheReadTokens ?? '未知') +
        ' token；' +
        saved.elapsedMs +
        ' ms。' +
        (saved.success ? '' : '本次未提交，待重试。');
      return { id, content };
    });
  };
}
