#!/usr/bin/env node
// Minimal CodeAgent stand-in used by the agent-codeagent tests. It implements the subset of
// `codeagent serve` that the plugin actually calls, plus the 1.2605 human-readable CLI help.
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';

const argv = process.argv.slice(2);
const VERSION = process.env.FAKE_CODEAGENT_VERSION || '1.2616.0';

const HELP = [
  'Usage: codeagent [options] [command]',
  '',
  'Commands:',
  '  \u001b[32mserve\u001b[0m                       Start the local CodeAgent server',
  '  codeagent-cli               Print-mode compatible CLI',
  '',
  'Options:',
  '  --version                   Print the version',
  '  --help                      Print this help',
].join('\n');

if (argv.length === 1 && argv[0] === '--version') {
  process.stdout.write(VERSION + '\n');
  process.exit(0);
}
if (argv.length === 1 && argv[0] === '--help') {
  process.stdout.write(HELP + '\n');
  process.exit(0);
}

function violation(message) {
  process.stderr.write(`fake-codeagent violation: ${message}\n`);
  process.exit(3);
}

function parseServeArgs(args) {
  const options = { host: '127.0.0.1', port: 0, token: '', configDir: '', settings: '' };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === 'serve') continue;
    if (arg === '--host') options.host = args[++index];
    else if (arg === '--port') options.port = Number(args[++index]);
    else if (arg === '--token') options.token = args[++index];
    else if (arg === '--config-dir') options.configDir = args[++index];
    else if (arg === '--settings') options.settings = args[++index];
    else violation(`unknown serve argument ${arg}`);
  }
  return options;
}

if (argv[0] !== 'serve') violation(`unsupported command ${argv[0] ?? '<none>'}`);
const options = parseServeArgs(argv);
if (options.host !== '127.0.0.1') violation('serve host must be 127.0.0.1');
if (!Number.isInteger(options.port) || options.port <= 0 || options.port > 65535) violation('invalid port');
if (!/^[a-f0-9]{64}$/i.test(options.token)) violation('missing bearer token');
if (!options.configDir) violation('missing --config-dir');

const readOnlyExpected = process.env.FAKE_CODEAGENT_EXPECT_READONLY === '1';
if (readOnlyExpected) {
  if (!options.settings) violation('read-only turn is missing --settings');
  let settings;
  try {
    settings = JSON.parse(readFileSync(options.settings, 'utf8'));
  } catch {
    violation('read-only settings are not valid JSON');
  }
  const deny = settings?.permissions?.deny;
  for (const tool of ['Bash', 'PowerShell', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit']) {
    if (!Array.isArray(deny) || !deny.includes(tool)) violation(`read-only settings do not deny ${tool}`);
  }
}

if (process.env.FAKE_CODEAGENT_EXPECT_MCP !== undefined) {
  let expected;
  try {
    expected = JSON.parse(process.env.FAKE_CODEAGENT_EXPECT_MCP);
  } catch {
    violation('FAKE_CODEAGENT_EXPECT_MCP is not valid JSON');
  }
  const home = process.env.USERPROFILE || process.env.HOME;
  let state;
  try {
    state = JSON.parse(readFileSync(join(home, '.cac.json'), 'utf8'));
  } catch {
    violation('shadow HOME has no .cac.json');
  }
  const names = Object.keys(state?.mcpServers ?? {}).sort();
  if (JSON.stringify(names) !== JSON.stringify([...expected].sort())) {
    violation(`mcp servers mismatch: ${JSON.stringify(names)}`);
  }
}

if (process.env.FAKE_CODEAGENT_EXPECT_TURN_HOME === '1') {
  const home = process.env.USERPROFILE || process.env.HOME || '';
  if (!/(^|[\\/])shadow-home([\\/]|$)/.test(home)) violation('serve process is not running under the turn shadow home');
  if (!existsSync(join(home, '.cac.json'))) violation('turn shadow home has no .cac.json');
  const profile = process.env.FAKE_CODEAGENT_EXPECT_REAL_HOME;
  const restored = process.env.FAKE_CODEAGENT_EXPECT_TURN_CACHES === '1';
  if (profile) {
    const caches = restored
      ? {
          XDG_CONFIG_HOME: join(profile, '.config'),
          XDG_DATA_HOME: join(profile, '.local', 'share'),
          XDG_CACHE_HOME: join(profile, '.cache'),
          ...(process.platform === 'win32'
            ? {
                APPDATA: join(profile, 'AppData', 'Roaming'),
                LOCALAPPDATA: join(profile, 'AppData', 'Local'),
              }
            : {}),
        }
      : Object.fromEntries(
          [
            'XDG_CONFIG_HOME',
            'XDG_DATA_HOME',
            'XDG_CACHE_HOME',
            ...(process.platform === 'win32' ? ['APPDATA', 'LOCALAPPDATA'] : []),
          ].map((key) => [key, home]),
        );
    for (const [key, value] of Object.entries(caches)) {
      if (process.env[key] !== value) {
        violation(restored
          ? `${key} was not restored to the real profile`
          : `${key} did not stay in the shadow home`);
      }
    }
  }
}

if (process.env.FAKE_CODEAGENT_PID_LOG) {
  appendFileSync(process.env.FAKE_CODEAGENT_PID_LOG, process.pid + '\n');
}

const sessions = new Map();
for (const id of String(process.env.FAKE_CODEAGENT_SESSION_IDS ?? '').split(',')) {
  if (id) sessions.set(id, { id, model: { providerID: 'fixture-provider', id: 'fixture-model' } });
}
const clients = new Set();
const pendingPermissions = new Map();
const abortedSessions = new Set();
let createdCount = 0;
let thinkingRejected = false;

function record(file, value) {
  if (file) appendFileSync(file, JSON.stringify(value) + '\n');
}

function sendJson(response, status, body) {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(text),
  });
  response.end(text);
}

function readBody(request) {
  return new Promise((resolve) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        resolve({});
      }
    });
    request.on('error', () => resolve({}));
  });
}

function broadcast(event) {
  for (const client of clients) {
    try {
      client.write(`data: ${JSON.stringify(event)}\n\n`);
    } catch {
      clients.delete(client);
    }
  }
}

function projectSlug() {
  return process.cwd().replace(/[^A-Za-z0-9]/g, '-');
}

function writeTranscript(sessionId, text) {
  const directory = join(options.configDir, 'projects', projectSlug());
  mkdirSync(directory, { recursive: true });
  const now = Date.now();
  const entries = [
    {
      type: 'user',
      sessionId,
      cwd: process.cwd(),
      timestamp: now,
      message: { role: 'user', content: 'fixture prompt' },
    },
    {
      type: 'assistant',
      sessionId,
      cwd: process.cwd(),
      timestamp: now,
      message: {
        id: `msg-${sessionId}`,
        model: 'fixture-model',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text }],
      },
    },
    { type: 'system', subtype: 'turn_duration', sessionId, cwd: process.cwd(), timestamp: now },
  ];
  writeFileSync(join(directory, `${sessionId}.jsonl`), entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
}

function waitForPermission(id) {
  if (process.env.FAKE_CODEAGENT_PERMISSION !== '1') return Promise.resolve();
  const gate = Promise.withResolvers();
  pendingPermissions.set(id, gate);
  const timer = setTimeout(() => {
    pendingPermissions.delete(id);
    gate.resolve();
  }, 15_000);
  timer.unref?.();
  return gate.promise.finally(() => clearTimeout(timer));
}

async function runPrompt(session, body) {
  const parts = Array.isArray(body.parts) ? body.parts : [];
  const images = parts.filter((part) => part?.type === 'file');
  if (process.env.FAKE_CODEAGENT_EXPECT_IMAGES !== undefined) {
    const expected = Number(process.env.FAKE_CODEAGENT_EXPECT_IMAGES);
    if (images.length !== expected) violation(`expected ${expected} images, received ${images.length}`);
    for (const image of images) {
      if (image.type !== 'file' || !/^data:image\//.test(String(image.url || ''))) {
        violation('image part is not a data URL file');
      }
    }
  }
  if (process.env.FAKE_CODEAGENT_EXPECT_APPEND !== undefined) {
    if (String(body.append_system_prompt ?? '') !== process.env.FAKE_CODEAGENT_EXPECT_APPEND) {
      violation(`append_system_prompt mismatch: ${JSON.stringify(body.append_system_prompt)}`);
    }
  }
  const expectedMode = process.env.FAKE_CODEAGENT_EXPECT_PERMISSION_MODE;
  if (expectedMode && body.permission_mode !== expectedMode) {
    violation(`permission_mode mismatch: ${body.permission_mode}`);
  }
  if (process.env.FAKE_CODEAGENT_EXPECT_MODEL === '1') {
    if (body.model?.modelID !== 'fixture-model' || body.model?.providerID !== 'fixture-provider') {
      violation(`model mismatch: ${JSON.stringify(body.model)}`);
    }
  }
  if (process.env.FAKE_CODEAGENT_DISCONNECT === '1') {
    writeTranscript(session.id, 'recovered fixture answer');
    for (const client of clients) client.destroy();
    clients.clear();
    return;
  }

  broadcast({ type: 'session.status', properties: { sessionID: session.id, status: { type: 'busy' } } });
  broadcast({
    type: 'message.part.delta',
    properties: {
      sessionID: session.id,
      messageID: 'msg-1',
      partID: 'part-thinking',
      field: 'thinking',
      delta: 'considering',
    },
  });
  for (const delta of ['fixture ', 'answer']) {
    broadcast({
      type: 'message.part.delta',
      properties: { sessionID: session.id, messageID: 'msg-1', partID: 'part-text', field: 'text', delta },
    });
  }
  if (process.env.FAKE_CODEAGENT_SLOW === '1') {
    await new Promise((resolve) => setTimeout(resolve, 30_000));
    if (abortedSessions.has(session.id)) return;
  }
  broadcast({
    type: 'message.updated',
    properties: {
      sessionID: session.id,
      info: {
        id: 'msg-1',
        role: 'assistant',
        tokens: { input: 5, output: 7, reasoning: 1, cache: { read: 3, write: 2 } },
      },
    },
  });
  broadcast({
    type: 'message.part.updated',
    properties: {
      sessionID: session.id,
      part: {
        id: 'part-tool',
        messageID: 'msg-1',
        type: 'tool',
        callID: 'call-1',
        tool: 'read',
        state: { status: 'running', input: { file_path: 'fixture.txt' } },
      },
    },
  });
  broadcast({
    type: 'message.part.updated',
    properties: {
      sessionID: session.id,
      part: {
        id: 'part-tool',
        messageID: 'msg-1',
        type: 'tool',
        callID: 'call-1',
        tool: 'read',
        state: { status: 'completed', input: { file_path: 'fixture.txt' }, output: 'tool output' },
      },
    },
  });
  if (process.env.FAKE_CODEAGENT_PERMISSION === '1') {
    broadcast({
      type: 'permission.asked',
      properties: {
        sessionID: session.id,
        id: 'perm-1',
        permission: 'bash',
        tool: { callID: 'call-perm' },
        metadata: { command: 'echo fixture' },
      },
    });
    await waitForPermission('perm-1');
  }
  writeTranscript(session.id, 'fixture answer');
  if (abortedSessions.has(session.id)) return;
  broadcast({ type: 'session.status', properties: { sessionID: session.id, status: { type: 'idle' } } });
  broadcast({ type: 'session.idle', properties: { sessionID: session.id } });
}

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url || '/', 'http://127.0.0.1');
  const path = url.pathname;
  if (request.headers.authorization !== `Bearer ${options.token}`) {
    sendJson(response, 401, { error: 'unauthorized' });
    return;
  }

  if (request.method === 'GET' && path === '/api/v1/global/health') {
    sendJson(response, 200, { healthy: true, version: VERSION });
    return;
  }
  if (request.method === 'GET' && path === '/api/v2/config/providers') {
    const status = Number(process.env.FAKE_CODEAGENT_PROVIDERS_STATUS || 200);
    if (status !== 200) {
      sendJson(response, status, { error: 'providers unavailable' });
      return;
    }
    sendJson(response, 200, {
      providers: [
        {
          id: 'fixture-provider',
          display_name: 'Fixture Provider',
          models: {
            'fixture-model': {
              id: 'fixture-model',
              display_name: 'Fixture Model',
              max_context_tokens: 200000,
              supports_thinking: true,
            },
          },
        },
      ],
      creditUsage: { quotas: [{ type: 'requests', used: 1, total: 10, remaining: 9 }] },
    });
    return;
  }
  if (request.method === 'GET' && path === '/api/v2/event') {
    response.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    response.write(': connected\n\n');
    clients.add(response);
    request.on('close', () => clients.delete(response));
    return;
  }
  if (request.method === 'POST' && path === '/api/v2/session') {
    const body = await readBody(request);
    const id = `fixture-${String(++createdCount).padStart(4, '0')}-${randomUUID().replace(/-/g, '').slice(0, 8)}`;
    sessions.set(id, { id, model: body.model });
    sendJson(response, 200, { id });
    return;
  }

  const sessionMatch = /^\/api\/v2\/session\/([^/]+)(?:\/(message|prompt_async|abort|summarize))?$/.exec(path);
  if (sessionMatch) {
    const id = decodeURIComponent(sessionMatch[1]);
    const action = sessionMatch[2];
    const session = sessions.get(id);
    if (request.method === 'GET' && !action) {
      if (!session) sendJson(response, 404, { error: 'session not found' });
      else sendJson(response, 200, { id, model: session.model ?? { providerID: 'fixture-provider', id: 'fixture-model' } });
      return;
    }
    if (!session) {
      sendJson(response, 404, { error: 'session not found' });
      return;
    }
    if (request.method === 'GET' && action === 'message') {
      sendJson(response, 200, { data: [] });
      return;
    }
    if (request.method === 'POST' && action === 'prompt_async') {
      const body = await readBody(request);
      record(process.env.FAKE_CODEAGENT_PROMPT_LOG, body);
      const rejectThinking =
        Boolean(body.thinking_config) &&
        process.env.FAKE_CODEAGENT_REJECT_THINKING === '1' &&
        !thinkingRejected;
      if (rejectThinking) {
        thinkingRejected = true;
        sendJson(response, 422, { error: 'thinking is not supported by this fixture model' });
        return;
      }
      sendJson(response, 200, { ok: true });
      runPrompt(session, body).catch((error) => {
        process.stderr.write(`fake-codeagent prompt failed: ${error?.message ?? error}\n`);
      });
      return;
    }
    if (request.method === 'POST' && action === 'abort') {
      abortedSessions.add(id);
      record(process.env.FAKE_CODEAGENT_ABORT_LOG, { sessionId: id });
      broadcast({
        type: 'session.error',
        properties: { sessionID: id, error: { name: 'MessageAbortedError', message: 'aborted' } },
      });
      sendJson(response, 200, { ok: true });
      return;
    }
    if (request.method === 'POST' && action === 'summarize') {
      const body = await readBody(request);
      record(process.env.FAKE_CODEAGENT_SUMMARIZE_LOG, body);
      sendJson(response, 200, { messageID: 'fixture-compact-marker' });
      return;
    }
  }

  const permissionMatch = /^\/api\/v1\/permission\/([^/]+)\/reply$/.exec(path);
  if (request.method === 'POST' && permissionMatch) {
    const requestId = decodeURIComponent(permissionMatch[1]);
    const body = await readBody(request);
    record(process.env.FAKE_CODEAGENT_PERMISSION_LOG, {
      id: requestId,
      reply: body.reply,
      ...(body.message ? { message: body.message } : {}),
    });
    const gate = pendingPermissions.get(requestId);
    pendingPermissions.delete(requestId);
    gate?.resolve();
    sendJson(response, 200, { ok: true });
    return;
  }

  if (request.method === 'POST' && /^\/api\/v1\/question\/[^/]+\/reject$/.test(path)) {
    sendJson(response, 200, { ok: true });
    return;
  }

  sendJson(response, 404, { error: 'not found' });
});

server.listen(options.port, options.host, () => {
  process.stdout.write(`fake codeagent serve listening on ${options.host}:${server.address().port}\n`);
});
