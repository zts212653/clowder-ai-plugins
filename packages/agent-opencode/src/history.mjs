import { isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { humanSessionFirstLine, isCatCafeSessionInput } from '../../acp-runtime-utils/src/session-preview.mjs';
import { resolveOpenCodeHistoryPath } from './history-paths.mjs';
import { assertOpenCodeSessionProcessInactive } from './history-writer.mjs';

const candidateLimit = 200;
const nativeId = /^ses_[A-Za-z0-9]{1,196}$/;

function readOnlyDatabase(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 1000');
  return db;
}

function usesV2Index(db) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'session_v2'").get());
}

function firstUserPreview(db, sessionId, modern) {
  try {
    const { text } = db.prepare(
      modern
        ? "SELECT substr(json_extract(data, '$.text'), 1, 2000) AS text FROM session_message INDEXED BY session_message_session_type_seq_idx WHERE session_id = ? AND type = 'user' ORDER BY seq LIMIT 1"
        : "SELECT substr(json_extract(data, '$.text'), 1, 2000) AS text FROM part INDEXED BY part_message_id_id_idx WHERE message_id = (SELECT id FROM message INDEXED BY message_session_time_created_id_idx WHERE session_id = ? AND json_extract(data, '$.role') = 'user' ORDER BY time_created, id LIMIT 1) AND json_extract(data, '$.type') = 'text' AND coalesce(json_extract(data, '$.synthetic'), 0) = 0 ORDER BY id LIMIT 1",
    ).get(sessionId) ?? {};
    return typeof text === 'string' ? text : '';
  } catch {
    // Missing native indexes must not trigger a transcript scan.
    return '';
  }
}

export function readOpenCodeLocalSessions(path, selection) {
  const exact = 'sessionId' in selection;
  if (exact && !nativeId.test(selection.sessionId)) throw new Error('Invalid OpenCode session ID');
  if (!exact && (!Number.isInteger(selection.limit) || selection.limit < 1 || selection.limit > candidateLimit))
    throw new Error('Invalid recent-session limit');
  const db = readOnlyDatabase(path);
  try {
    const modern = usesV2Index(db);
    const table = modern ? 'session_v2' : 'session';
    const rows = exact
      ? db.prepare('SELECT id, directory, time_updated, parent_id FROM ' + table + ' WHERE id = ?').all(selection.sessionId)
      : db.prepare('SELECT id, directory, time_updated, parent_id FROM ' + table + ' WHERE time_archived IS NULL AND parent_id IS NULL ORDER BY time_updated DESC LIMIT ?').all(candidateLimit + 1);
    if (exact && rows[0]?.parent_id != null)
      throw Object.assign(new Error('Subagent sessions cannot be imported'), { code: 'SESSION_NOT_TOP_LEVEL' });
    const limit = exact ? 1 : selection.limit;
    const sessions = rows.slice(0, candidateLimit).flatMap((row) => {
      if (!nativeId.test(row.id) || typeof row.directory !== 'string' || !isAbsolute(row.directory) ||
          !Number.isFinite(row.time_updated) || row.time_updated < 0) return [];
      const preview = exact ? '' : firstUserPreview(db, row.id, modern);
      if (!exact && isCatCafeSessionInput(preview)) return [];
      return [{
        sessionId: row.id,
        clientId: 'opencode',
        projectPath: row.directory,
        firstPrompt: humanSessionFirstLine(preview),
        lastActivityAt: row.time_updated,
        turnCount: null,
      }];
    });
    if (exact && sessions.length !== 1) throw new Error('OpenCode session metadata unavailable');
    return { sessions: sessions.slice(0, limit), limited: rows.length > candidateLimit || sessions.length > limit };
  } finally {
    db.close();
  }
}

export function readOpenCodeIdleSessionMetadata(path, sessionId) {
  const [session] = readOpenCodeLocalSessions(path, { sessionId }).sessions;
  const db = readOnlyDatabase(path);
  try {
    const row = db.prepare(
      usesV2Index(db)
        ? 'SELECT max(time_updated, time_busy) AS updatedAt, NULL AS completed FROM session_v2 WHERE id = ? AND time_busy IS NOT NULL AND (time_idle IS NULL OR time_idle < time_busy)'
        : "SELECT time_updated AS updatedAt, json_extract(data, '$.time.completed') AS completed FROM message WHERE session_id = ? AND json_extract(data, '$.role') = 'assistant' ORDER BY time_created DESC LIMIT 1",
    ).get(sessionId);
    if (row?.completed === null && Math.max(row.updatedAt, session.lastActivityAt) >= Date.now() - 600_000)
      throw Object.assign(new Error('This OpenCode session has a recently active unfinished turn'), { code: 'SESSION_ACTIVE_WRITER' });
  } finally {
    db.close();
  }
  return session;
}

export async function inspectOpenCodeLocalSession(path, sessionId) {
  const session = readOpenCodeIdleSessionMetadata(path, sessionId);
  await assertOpenCodeSessionProcessInactive(sessionId);
  return session;
}

export async function readOpenCodeHistory(input) {
  const path = resolveOpenCodeHistoryPath(input);
  const selection = input.localSession;
  if ('limit' in selection) return readOpenCodeLocalSessions(path, selection);
  try {
    return await inspectOpenCodeLocalSession(path, selection.sessionId);
  } catch (error) {
    if (error.code === 'SESSION_ACTIVE_WRITER' || error.code === 'SESSION_NOT_TOP_LEVEL')
      return { blocked: error.code };
    throw error;
  }
}
