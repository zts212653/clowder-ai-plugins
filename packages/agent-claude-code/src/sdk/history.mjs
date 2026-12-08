import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { humanSessionFirstLine, isCatCafeSessionInput } from '../../../acp-runtime-utils/src/session-preview.mjs';
import { assertNativeHistoryIdle, sdkTranscriptPath } from './native-profile-session.mjs';

const LOCAL_SESSION_CANDIDATE_LIMIT = 200;
const MAX_INDEX_BYTES = 2 * 1024 * 1024;
const MAX_ENTRY_BYTES = 65536;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** CLI input-history index only. Never enumerate projects or open a conversation transcript. */
async function readIndexTail(path) {
  let file;
  try {
    const stat = await lstat(path);
    const physical = await realpath(path);
    if (!stat.isFile() || (process.platform === 'win32' ? physical.toLowerCase() !== path.toLowerCase() : physical !== path))
      throw new Error('Claude session index is not a physical file');
    file = await open(path, 'r');
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')
      return { text: '', complete: true };
    throw error;
  }
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error('Claude session index is not a regular file');
    const start = Math.max(0, info.size - MAX_INDEX_BYTES);
    const buffer = Buffer.alloc(Math.min(info.size, MAX_INDEX_BYTES));
    let count = 0;
    while (count < buffer.length) {
      const read = await file.read(buffer, count, buffer.length - count, start + count);
      if (!read.bytesRead) break;
      count += read.bytesRead;
    }
    const text = buffer.toString('utf8', 0, count);
    return { text: start ? text.slice(text.indexOf('\n') + 1) : text, complete: start === 0 };
  } finally {
    await file.close();
  }
}

export async function readClaudeRecentSessionIndex(limit, configRoot) {
  if (!Number.isInteger(limit) || limit < 1 || limit > LOCAL_SESSION_CANDIDATE_LIMIT)
    throw new Error('Invalid recent-session limit');
  const index = await readIndexTail(join(configRoot, 'history.jsonl'));
  const sessions = new Map();
  let complete = index.complete;
  const cafeOrigins = new Set();
  let parsed = 0;
  for (const line of index.text.split('\n')) {
    if (++parsed % 128 === 0) await setImmediate();
    if (!line.trim()) continue;
    if (Buffer.byteLength(line, 'utf8') > MAX_ENTRY_BYTES) {
      complete = false;
      continue;
    }
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      complete = false;
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;
    if (
      typeof entry.sessionId !== 'string' ||
      !UUID.test(entry.sessionId) ||
      typeof entry.project !== 'string' ||
      !isAbsolute(entry.project) ||
      typeof entry.timestamp !== 'number' ||
      !Number.isFinite(entry.timestamp) ||
      entry.timestamp < 0 ||
      typeof entry.display !== 'string' ||
      !entry.display.trim() ||
      entry.display.trim().startsWith('/')
    )
      continue;
    const prompt = humanSessionFirstLine(entry.display);
    const prior = sessions.get(entry.sessionId);
    if (!prior) {
      if (isCatCafeSessionInput(entry.display)) cafeOrigins.add(entry.sessionId);
      sessions.set(entry.sessionId, {
        sessionId: entry.sessionId,
        clientId: 'anthropic',
        projectPath: entry.project,
        firstPrompt: prompt,
        recentPrompt: prompt,
        lastActivityAt: entry.timestamp,
        turnCount: null,
      });
    } else if (entry.timestamp >= prior.lastActivityAt) {
      if (!prior.firstPrompt && prompt) prior.firstPrompt = prompt;
      prior.recentPrompt = prompt;
      prior.lastActivityAt = entry.timestamp;
      prior.projectPath = entry.project;
    }
  }
  // A bounded tail cannot prove which input started a session. Use first-input
  // evidence only with a complete index; the claim filter still covers known records.
  const ordered = [...sessions.values()]
    .filter((s) => !complete || !cafeOrigins.has(s.sessionId))
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  return {
    sessions: ordered.slice(0, limit).map((s) => ({ ...s, firstPrompt: complete ? s.firstPrompt : '' })),
    limited: !complete || ordered.length > limit,
  };
}

export async function readClaudeHistory(launch) {
  const input = launch.localSession;
  const configured = launch.nativeEnvironment?.CLAUDE_CONFIG_DIR ??
    (launch.useNativeHistoryHome ? join(launch.hostHome, '.claude') : undefined);
  const root = configured && await realpath(configured).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  const samePath = (left, right) => process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
  const available = root && samePath(root, configured) && (await lstat(root)).isDirectory();
  if ('limit' in input) return available
    ? readClaudeRecentSessionIndex(input.limit, root)
    : { sessions: [], limited: false };
  if (!available || !UUID.test(input.sessionId)) throw new Error('Claude local history is unavailable');
  process.env.CLAUDE_CONFIG_DIR = root;
  const { getSessionInfo } = await import('@anthropic-ai/claude-agent-sdk');
  const info = await getSessionInfo(input.sessionId);
  if (info?.sessionId !== input.sessionId || !info.cwd || !isAbsolute(info.cwd))
    throw new Error('The original Claude Code session metadata is unavailable');
  const cwd = await realpath(info.cwd);
  const transcript = sdkTranscriptPath(root, cwd, input.sessionId);
  if (!(await lstat(transcript)).isFile() || !samePath(await realpath(transcript), transcript))
    throw new Error('Claude local history path is unsafe');
  await assertNativeHistoryIdle({ existingProfile: { path: root }, workspace: cwd, nativeSessionId: input.sessionId });
  return {
    sessionId: input.sessionId, clientId: 'anthropic', projectPath: cwd,
    firstPrompt: humanSessionFirstLine(info.firstPrompt ?? ''), lastActivityAt: info.lastModified, turnCount: null,
    historyFile: relative(root, transcript).split(sep).join('/'),
  };
}
