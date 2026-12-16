import { open, lstat, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { humanSessionFirstLine, isCatCafeSessionInput } from '../../acp-runtime-utils/src/session-preview.mjs';
import { projectSlugsFor, resolveConfigDir } from './config.mjs';

const LOCAL_SESSION_CANDIDATE_LIMIT = 200;
const MAX_INDEX_BYTES = 2 * 1024 * 1024;
const MAX_ENTRY_BYTES = 65536;
const MAX_TRANSCRIPT_SCAN_BYTES = 4 * 1024 * 1024;
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/;

const samePath = (left, right) =>
  process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;

async function verifyPhysicalFile(filePath, expectedError) {
  const stat = await lstat(filePath);
  const physical = await realpath(filePath);
  if (!stat.isFile() || stat.isSymbolicLink() || !samePath(physical, filePath)) {
    throw new Error(expectedError);
  }
  return stat;
}

async function readTailText(filePath, maxBytes) {
  let handle;
  try {
    await verifyPhysicalFile(filePath, 'CodeAgent session file is not a physical file');
    handle = await open(filePath, 'r');
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'ENOENT') {
      return { text: '', complete: true };
    }
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error('CodeAgent session file is not a regular file');
    const start = Math.max(0, info.size - maxBytes);
    const buffer = Buffer.alloc(Math.min(info.size, maxBytes));
    let count = 0;
    while (count < buffer.length) {
      const read = await handle.read(buffer, count, buffer.length - count, start + count);
      if (!read.bytesRead) break;
      count += read.bytesRead;
    }
    const text = buffer.toString('utf8', 0, count);
    return { text: start ? text.slice(text.indexOf('\n') + 1) : text, complete: start === 0 };
  } finally {
    await handle.close();
  }
}

function userEntryText(entry) {
  if (entry?.type !== 'user' || entry.isMeta || entry.isSidechain) return '';
  const content = entry.message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content) || content.some((b) => b?.type === 'tool_result')) return '';
  return content.filter((b) => b?.type === 'text').map((b) => b.text || '').join('\n');
}

function isInterruptedEntry(entry) {
  if (entry?.type !== 'user' || entry.isSidechain) return false;
  const check = (value) => /^\s*\[Request interrupted[^\]\n]*\]\s*$/.test(String(value || ''));
  const content = entry.message?.content;
  if (typeof content === 'string') return check(content);
  if (!Array.isArray(content)) return false;
  return content.some((b) => {
    if (b?.type === 'text') return check(b.text);
    if (b?.type === 'tool_result' && b.is_error === true) {
      const inner = Array.isArray(b.content) ? b.content.map((p) => p?.text || '').join('') : b.content;
      return check(inner);
    }
    return false;
  });
}

function isStopHookFeedback(entry) {
  return entry?.type === 'user' && /^\s*Stop hook feedback/i.test(userEntryText(entry));
}

function isTurnEndMark(entry) {
  return entry?.type === 'system' && (entry.subtype === 'stop_hook_summary' || entry.subtype === 'turn_duration');
}

/** Locate `<configDir>/projects/<slug>/<sessionId>.jsonl` safely without symlink escapes. */
export async function locateTranscript(configDir, cwd, sessionId) {
  if (!configDir || !SESSION_ID.test(String(sessionId || ''))) return null;
  const projectsDir = join(configDir, 'projects');
  const rootReal = await realpath(projectsDir).catch(() => null);
  if (!rootReal) return null;

  const candidateDirs = [];
  if (cwd) {
    for (const slug of projectSlugsFor(cwd)) candidateDirs.push(slug);
  }
  try {
    const entries = await readdir(rootReal, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.isSymbolicLink() && !candidateDirs.includes(entry.name)) {
        candidateDirs.push(entry.name);
      }
    }
  } catch {
    return null;
  }

  for (const dir of candidateDirs) {
    const candidate = join(rootReal, dir, `${sessionId}.jsonl`);
    try {
      await verifyPhysicalFile(candidate, 'CodeAgent transcript path is unsafe');
      return candidate;
    } catch {
      // Try next slug
    }
  }
  return null;
}

async function readIndexFromProjects(configRoot, limit) {
  const projectsDir = join(configRoot, 'projects');
  let dirs;
  try {
    dirs = await readdir(projectsDir, { withFileTypes: true });
  } catch {
    return { sessions: [], limited: false };
  }
  const sessions = [];
  for (const dir of dirs) {
    if (!dir.isDirectory() || dir.isSymbolicLink()) continue;
    const subDir = join(projectsDir, dir.name);
    let files;
    try {
      files = await readdir(subDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.isFile() || !file.name.endsWith('.jsonl')) continue;
      const sessionId = file.name.slice(0, -6);
      if (!SESSION_ID.test(sessionId)) continue;
      const fullPath = join(subDir, file.name);
      try {
        const meta = await inspectTranscriptFile(fullPath, sessionId);
        if (meta) sessions.push(meta);
      } catch {
        // Skip unreadable or symlinked transcripts
      }
      if (sessions.length >= LOCAL_SESSION_CANDIDATE_LIMIT) break;
    }
    if (sessions.length >= LOCAL_SESSION_CANDIDATE_LIMIT) break;
  }
  sessions.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  return {
    sessions: sessions.slice(0, limit),
    limited: sessions.length > limit,
  };
}

async function inspectTranscriptFile(transcriptPath, sessionId) {
  const stat = await verifyPhysicalFile(transcriptPath, 'CodeAgent local history path is unsafe');
  const { text } = await readTailText(transcriptPath, MAX_TRANSCRIPT_SCAN_BYTES);
  let projectPath = '';
  let firstPrompt = '';
  let recentPrompt = '';
  let lastActivityAt = Number.isFinite(stat.mtimeMs) ? Math.floor(stat.mtimeMs) : 0;
  let turnCount = 0;

  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;
    if (!projectPath && typeof entry.cwd === 'string' && isAbsolute(entry.cwd)) {
      projectPath = entry.cwd;
    }
    const ts = typeof entry.timestamp === 'number' ? entry.timestamp : Date.parse(entry.timestamp || '');
    if (Number.isFinite(ts) && ts > lastActivityAt) lastActivityAt = ts;
    if (entry.type === 'user' && !entry.isMeta && !entry.isSidechain && !isInterruptedEntry(entry) && !isStopHookFeedback(entry)) {
      const prompt = userEntryText(entry).trim();
      if (prompt && !prompt.startsWith('/')) {
        const clean = humanSessionFirstLine(prompt);
        if (clean) {
          if (!firstPrompt) firstPrompt = clean;
          recentPrompt = clean;
        }
        turnCount += 1;
      }
    }
  }

  if (!projectPath || !isAbsolute(projectPath)) return null;
  return {
    sessionId,
    clientId: 'acp',
    projectPath,
    firstPrompt,
    recentPrompt: recentPrompt || firstPrompt,
    lastActivityAt,
    turnCount,
  };
}

export async function readRecentSessionIndex(limit, configRoot) {
  if (!Number.isInteger(limit) || limit < 1 || limit > LOCAL_SESSION_CANDIDATE_LIMIT) {
    throw new Error('Invalid recent-session limit');
  }
  const index = await readTailText(join(configRoot, 'history.jsonl'), MAX_INDEX_BYTES);
  if (!index.text.trim()) {
    return readIndexFromProjects(configRoot, limit);
  }
  const sessions = new Map();
  let complete = index.complete;
  const clowderOrigins = new Set();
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
      !SESSION_ID.test(entry.sessionId) ||
      typeof entry.project !== 'string' ||
      !isAbsolute(entry.project) ||
      typeof entry.timestamp !== 'number' ||
      !Number.isFinite(entry.timestamp) ||
      entry.timestamp < 0 ||
      typeof entry.display !== 'string' ||
      !entry.display.trim() ||
      entry.display.trim().startsWith('/')
    ) {
      continue;
    }
    const prompt = humanSessionFirstLine(entry.display);
    const prior = sessions.get(entry.sessionId);
    if (!prior) {
      if (isCatCafeSessionInput(entry.display)) clowderOrigins.add(entry.sessionId);
      sessions.set(entry.sessionId, {
        sessionId: entry.sessionId,
        clientId: 'acp',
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

  const ordered = [...sessions.values()]
    .filter((s) => !complete || !clowderOrigins.has(s.sessionId))
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  return {
    sessions: ordered.slice(0, limit).map((s) => ({ ...s, firstPrompt: complete ? s.firstPrompt : '' })),
    limited: !complete || ordered.length > limit,
  };
}

export async function readCodeAgentHistory(launch) {
  const input = launch.localSession;
  const configured = resolveConfigDir(launch);
  const root = await realpath(configured).catch((error) => {
    if (error?.code === 'ENOENT') return null;
    throw error;
  });
  const available = Boolean(root && samePath(root, configured) && (await lstat(root)).isDirectory());
  if ('limit' in input) {
    return available ? readRecentSessionIndex(input.limit, root) : { sessions: [], limited: false };
  }
  if (!available || !SESSION_ID.test(String(input.sessionId || ''))) {
    throw new Error('CodeAgent local history is unavailable');
  }
  const transcript = await locateTranscript(root, input.workspace || launch.workspace, input.sessionId);
  if (!transcript) throw new Error('CodeAgent local session transcript is unavailable');
  const metadata = await inspectTranscriptFile(transcript, input.sessionId);
  if (!metadata) throw new Error('CodeAgent local session metadata is unavailable');
  return {
    ...metadata,
    historyFile: relative(root, transcript).split(sep).join('/'),
  };
}

/**
 * Recover terminal turn outcome from CodeAgent's JSONL transcript when SSE disconnects mid-turn
 * (ported from ai-hub-huawei core/codeagent-serve-client.js promptTurnOutcome).
 */
export async function extractTranscriptTurnOutcome(transcriptFile, { baseOffset = 0 } = {}) {
  if (!transcriptFile) return null;
  let handle;
  try {
    handle = await open(transcriptFile, 'r');
    const info = await handle.stat();
    const start = Number.isSafeInteger(baseOffset) && baseOffset >= 0 && baseOffset <= info.size
      ? Math.max(baseOffset, info.size - MAX_TRANSCRIPT_SCAN_BYTES)
      : Math.max(0, info.size - MAX_TRANSCRIPT_SCAN_BYTES);
    const length = info.size - start;
    if (length <= 0) return null;
    const buffer = Buffer.alloc(length);
    let readBytes = 0;
    while (readBytes < length) {
      const res = await handle.read(buffer, readBytes, length - readBytes, start + readBytes);
      if (!res.bytesRead) break;
      readBytes += res.bytesRead;
    }
    const text = buffer.toString('utf8', 0, readBytes);
    const lines = text.split(/\r?\n/);
    if (start > 0 && start !== baseOffset) lines.shift();

    const entries = [];
    for (const line of lines) {
      if (!line) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (entry?.isSidechain) continue;
      if (entry?.type === 'user' || entry?.type === 'assistant' || isTurnEndMark(entry)) {
        entries.push(entry);
      }
    }

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (isInterruptedEntry(entry)) {
        return { status: 'interrupted' };
      }
      if (entry.type !== 'assistant') continue;
      const msg = entry.message || {};
      const content = Array.isArray(msg.content) ? msg.content : [{ type: 'text', text: msg.content }];
      const msgText = content.filter((b) => b?.type === 'text').map((b) => b.text || '').join('\n');
      if (entry.isApiErrorMessage || (msg.model === '<synthetic>' && /^\s*API Error/i.test(msgText))) {
        return { status: 'failed', error: msgText.trim().slice(0, 300) || 'CodeAgent API error' };
      }
      if (!['end_turn', 'stop_sequence', 'max_tokens'].includes(msg.stop_reason)) continue;
      let j = i + 1;
      while (j < entries.length && msg.id && entries[j].type === 'assistant' && entries[j].message?.id === msg.id) j++;
      const next = entries[j];
      const marked = isTurnEndMark(next) && !isStopHookFeedback(entries.slice(j + 1).find((r) => !isTurnEndMark(r)));
      if (!marked && next) continue;
      const rows = msg.id ? entries.filter((r) => r.type === 'assistant' && r.message?.id === msg.id) : [entry];
      const blocks = rows.flatMap((r) => {
        const parts = Array.isArray(r.message?.content) ? r.message.content : [{ type: 'text', text: r.message?.content }];
        return parts
          .filter((b) => b?.type === 'text' && typeof b.text === 'string' && b.text.trim())
          .map((b) => b.text.replace(/\r\n/g, '\n'));
      });
      if (!blocks.length && !marked) continue;
      return {
        status: 'completed',
        stopReason: msg.stop_reason === 'max_tokens' ? 'max_tokens' : 'end_turn',
        text: blocks.join('\n\n'),
      };
    }
    return null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}
