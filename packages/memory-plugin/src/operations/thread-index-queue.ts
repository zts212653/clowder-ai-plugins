import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { applyThreadIndexWrite } from './index-threads.js';
import type { createOwnedThreadIndexRefresh } from './owned-thread-index-refresh.js';

export const threadIndexSchedule = 'thread-index';

export function createThreadIndexQueue(
  storage: { db: Database.Database; runWrite<T>(work: () => T | Promise<T>): Promise<T> },
  refresh: ReturnType<typeof createOwnedThreadIndexRefresh>,
  queueVectors?: () => void,
) {
  const { db } = storage;
  db.exec(`CREATE TABLE IF NOT EXISTS thread_index_pending (
    thread_id TEXT PRIMARY KEY,
    revision TEXT NOT NULL,
    attempted_at INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS thread_index_observed_messages (
    thread_id TEXT NOT NULL, message_id TEXT NOT NULL,
    PRIMARY KEY(thread_id, message_id)
  )`);
  const enqueue = db.prepare<[string, string]>(`
    INSERT INTO thread_index_pending (thread_id, revision) VALUES (?, ?)
    ON CONFLICT(thread_id) DO UPDATE SET revision=excluded.revision
  `);
  const observe = db.prepare<[string, string]>(
    'INSERT OR IGNORE INTO thread_index_observed_messages(thread_id,message_id) VALUES (?,?)',
  );
  const pending = db.prepare<[], { threadId: string; revision: string }>(`
    SELECT thread_id AS threadId, revision FROM thread_index_pending ORDER BY attempted_at, rowid LIMIT 8
  `);
  const read = db.prepare<[string], { threadId: string; revision: string }>(
    'SELECT thread_id AS threadId, revision FROM thread_index_pending WHERE thread_id=?',
  );
  const catchUpRequested = db.prepare<[], string>("SELECT value FROM embedding_meta WHERE key='thread_index_catch_up'").pluck();
  const markCatchUp = db.prepare<[string]>("INSERT OR REPLACE INTO embedding_meta(key,value) VALUES ('thread_index_catch_up',?)");
  const settleCatchUp = db.prepare<[string]>("DELETE FROM embedding_meta WHERE key='thread_index_catch_up' AND value=?");
  const attempted = db.prepare<[number, string]>('UPDATE thread_index_pending SET attempted_at=? WHERE thread_id=?');
  const done = db.prepare<[string, string]>('DELETE FROM thread_index_pending WHERE thread_id=? AND revision=?');

  return {
    requestCatchUp(assertCurrent: () => Promise<void>) {
      return storage.runWrite(async () => {
        await assertCurrent();
        markCatchUp.run(randomUUID());
      });
    },
    mark(threadId: string, assertCurrent: () => Promise<void>, message?: { id: string; content: string }) {
      return storage.runWrite(async () => {
        await assertCurrent();
        db.transaction(() => {
          enqueue.run(threadId, randomUUID());
          if (!message || !observe.run(threadId, message.id).changes) return;
          const tokens = Math.ceil(message.content.length / 4);
          const signals =
            (/(?:决定|agreed|kd-|decided|confirmed)/i.test(message.content) ? 1 : 0) |
            (/(?:\.ts|\.js|\.tsx|pr\s*#|commit|merge|diff)/i.test(message.content) ? 2 : 0) |
            (/(?:fix|bug|error|修复|报错)/i.test(message.content) ? 4 : 0);
          applyThreadIndexWrite(db, { kind: 'delta', threadId, tokens, signals });
        }).immediate();
      });
    },
    async flush(signal: AbortSignal, assertCurrent: () => Promise<void>, target?: string) {
      const current = async () => {
        signal.throwIfAborted();
        await assertCurrent();
        signal.throwIfAborted();
      };
      const catchUp = target ? undefined : catchUpRequested.get();
      if (catchUp) {
        await refresh({ signal, assertCurrent });
        await storage.runWrite(async () => {
          await current();
          db.transaction(() => {
            queueVectors?.();
            settleCatchUp.run(catchUp);
          }).immediate();
        });
      }
      const items = target ? read.all(target) : pending.all();
      let refreshed = 0;
      for (const { threadId, revision } of items) {
        await storage.runWrite(async () => {
          await current();
          attempted.run(Date.now(), threadId);
        });
        const result = await refresh({ threadId, signal, assertCurrent }).catch(async (error) => {
          await current();
          console.warn('[memory] pending thread index will retry', error);
        });
        if (!result) continue;
        await storage.runWrite(async () => {
          await current();
          db.transaction(() => {
            queueVectors?.();
            done.run(threadId, revision);
          }).immediate();
        });
        refreshed++;
      }
      return { refreshed };
    },
  };
}
