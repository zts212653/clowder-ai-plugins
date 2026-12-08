import { isAbsolute } from 'node:path';
import { record } from './app-server/capability-ingestion.mjs';

const LOCAL_SESSION_CANDIDATE_LIMIT = 200;

const INDEX_PAGE_SIZE = 50;
const MAX_INDEX_PAGES = 4;

export async function listCodexImportSessions(client, limit) {
  if (!Number.isInteger(limit) || limit < 1 || limit > LOCAL_SESSION_CANDIDATE_LIMIT)
    throw new Error('Invalid recent-session limit');
  // Read interactive sources separately: newer Cafe exec/Desktop carriers must
  // not consume the CLI page. Headless exec sessions remain importable by ID.
  async function readPage(source, pageSize, cursor) {
    const response = record(
      await client.request('thread/list', {
        limit: pageSize,
        ...(cursor ? { cursor } : {}),
        useStateDbOnly: true,
        sortKey: 'updated_at',
        sortDirection: 'desc',
        sourceKinds: [source],
      }),
    );
    if (!Array.isArray(response?.data)) throw new Error('Native session index is unavailable');
    const sessions = [];
    for (const raw of response.data.slice(0, pageSize)) {
      // Local app-server rejects originators filters. Cafe and Desktop both
      // report vscode; use indexed originator without opening the rollout.
      const thread = record(raw);
      if (
        thread?.originator === 'cat-cafe' ||
        (typeof thread?.preview === 'string' && isCatCafeSessionInput(thread.preview))
      )
        continue;
      try {
        sessions.push(projectCodexLocalSession(raw));
      } catch {
        // A stale/invalid index row cannot expand the read into a transcript.
      }
    }
    return {
      sessions,
      cursor: typeof response.nextCursor === 'string' && response.nextCursor ? response.nextCursor : undefined,
    };
  }

  const cli = await readPage('cli', Math.min(limit, INDEX_PAGE_SIZE));
  const sessions = new Map(cli.sessions.map((session) => [session.sessionId, session]));
  const desktopIds = new Set();
  let cursor;
  for (let page = 0; page < MAX_INDEX_PAGES; page++) {
    const desktop = await readPage('vscode', INDEX_PAGE_SIZE, cursor);
    for (const session of desktop.sessions) {
      desktopIds.add(session.sessionId);
      const previous = sessions.get(session.sessionId);
      if (!previous || previous.lastActivityAt < session.lastActivityAt) sessions.set(session.sessionId, session);
    }
    cursor = desktop.cursor;
    if (desktopIds.size >= limit || !cursor) break;
  }
  return {
    sessions: [...sessions.values()].sort((a, b) => b.lastActivityAt - a.lastActivityAt).slice(0, limit),
    limited: Boolean(cli.cursor || cursor) || sessions.size > limit,
  };
}

function projectCodexLocalSession(raw) {
  const thread = record(raw);
  if (typeof thread?.id !== 'string' || typeof thread.cwd !== 'string' || !isAbsolute(thread.cwd)) {
    throw Object.assign(new Error('The native session metadata is unavailable'), {
      code: 'SESSION_METADATA_UNAVAILABLE',
    });
  }
  return {
    sessionId: thread.id,
    clientId: 'openai',
    firstPrompt: typeof thread.preview === 'string' ? humanSessionFirstLine(thread.preview) : '',
    projectPath: thread.cwd,
    lastActivityAt: typeof thread.updatedAt === 'number' ? thread.updatedAt * 1000 : 0,
    turnCount: null,
  };
}

export async function inspectCodexImportSession(client, sessionId) {
  const raw = record(await client.request('thread/read', { threadId: sessionId, includeTurns: false }));
  const metadata = projectCodexLocalSession(raw?.thread);
  if (metadata.sessionId !== sessionId) throw new Error('Native session read returned a different ID');
  const resumed = record(
    await client.request('thread/resume', { threadId: sessionId, excludeTurns: true }).catch((error) => {
      if (error instanceof Error && error.message.trim() === `thread ${sessionId} already has an active writer`)
        throw Object.assign(new Error('This session is running in Codex'), { code: 'SESSION_ACTIVE_WRITER' });
      throw error;
    }),
  );
  if (record(resumed?.thread)?.id !== sessionId) throw new Error('The original native session could not be resumed');
  return metadata;
}

export function inspectCodexRolloutSnapshot(sessionId, { prefix, lastActivityAt }) {
  const first = prefix.indexOf('\n');
  if (first < 0) throw new Error('Codex rollout metadata is incomplete');
  const header = JSON.parse(prefix.slice(0, first));
  const metadata = header?.payload;
  if (header?.type !== 'session_meta' || metadata?.id !== sessionId ||
      metadata.model_provider !== 'custom' || typeof metadata.cwd !== 'string' || !isAbsolute(metadata.cwd))
    throw new Error('Codex rollout has a different session, provider or workspace');
  let preview = '';
  for (const line of prefix.slice(first + 1, prefix.lastIndexOf('\n')).split('\n')) {
    if (!line.includes('"user_message"') && !line.includes('"UserMessage"')) continue;
    const event = JSON.parse(line);
    if (event?.type !== 'event_msg') continue;
    const payload = event.payload;
    const text = payload?.type === 'user_message' ? payload.message
      : payload?.type === 'item_completed' && payload.item?.type === 'UserMessage' && Array.isArray(payload.item.content)
        ? payload.item.content.find(item => item?.type === 'text')?.text : undefined;
    if (typeof text !== 'string' || !text) continue;
    preview = text;
    break;
  }
  return { ...projectCodexLocalSession({ id: sessionId, cwd: metadata.cwd, preview }), lastActivityAt };
}

function isCatCafeSessionInput(value) {
  let text = value.slice(0, 2000).trim();
  // These plugin envelopes precede the original input. Only skip complete known
  // blocks; an unknown/clipped preamble is not evidence of Cafe ownership.
  const plugins = [
    /^\[search-mode\]\s*MAXIMIZE SEARCH EFFORT\.[\s\S]*?NEVER stop at first result - be exhaustive\./,
    /^\[analyze-mode\]\s*ANALYSIS MODE\.[\s\S]*?SYNTHESIZE findings before proceeding\./,
    /^MANDATORY delegate_task params:[^\n]*\nExample: delegate_task\([^\n]*\)/,
  ];
  let skippedPlugin = false;
  for (const plugin of plugins) {
    const block = plugin.exec(text);
    if (block) {
      skippedPlugin = true;
      text = text
        .slice(block[0].length)
        .trim()
        .replace(/^---\s*\n\s*/, '');
    }
  }
  if (skippedPlugin) text = text.replace(/^["']/, '');
  if (/^["']?你是 [^\r\n（）]{1,80}（[^\r\n（）]{1,80}），由 opencode 提供的 AI 猫猫(?:[。.!！]|\r?\n|$)/.test(text))
    return true;
  return /^(?:<runtime-routing-context>|>\s*L0 Staging Layer\b|Identity:|\[Context Continuity\])/.test(text);
}

/** Only strip recognized leading envelopes. A clipped index is not evidence of a human request. */
function humanSessionFirstLine(value) {
  let text = value.trim();
  for (let pass = 0; pass < 6; pass++) {
    const wrapper = /^<(runtime-routing-context|environment_context|system_instructions|user_instructions)>/.exec(text);
    if (wrapper) {
      const end = text.indexOf(`</${wrapper[1]}>`);
      if (end < 0) return '';
      text = text
        .slice(end + wrapper[1].length + 3)
        .trim()
        .replace(/^---\s*/, '');
      continue;
    }
    if (/^# Files mentioned by the user:/i.test(text)) {
      const request = /(?:^|\n)## (?:My request(?: for Codex)?|User request):\s*\n/.exec(text);
      if (!request) return '';
      text = text.slice(request.index + request[0].length).trim();
      continue;
    }
    if (
      /^(?:>\s*L0 Staging Layer|Identity:|\[Context Continuity\]|\[(?:search|analyze)-mode\]|# AGENTS\.md instructions|<realtime_delegation>|<user_request>\s*$)/.test(
        text,
      )
    )
      return '';
    return text.split('\n', 1)[0].trim().slice(0, 500);
  }
  return '';
}
