import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { canonicalDir, spawnCodeAgent } from './config.mjs';

export const HEALTH_PATH = '/api/v1/global/health';

const EFFORT_BUDGET = Object.freeze({
  low: 4000,
  medium: 10000,
  high: 20000,
  max: 32000,
});

export function thinkingConfigFor(effort) {
  const key = typeof effort === 'string' ? effort.trim().toLowerCase() : '';
  if (key === 'off') return { type: 'disabled' };
  return EFFORT_BUDGET[key] ? { type: 'enabled', budget_tokens: EFFORT_BUDGET[key] } : null;
}

const TOOL_NAMES = Object.freeze({
  edit: 'Edit',
  multiedit: 'MultiEdit',
  write: 'Write',
  bash: 'Bash',
  powershell: 'PowerShell',
  read: 'Read',
  grep: 'Grep',
  glob: 'Glob',
  todowrite: 'TodoWrite',
  task: 'Task',
  webfetch: 'WebFetch',
  websearch: 'WebSearch',
  ls: 'LS',
  list: 'LS',
  notebookedit: 'NotebookEdit',
});

const pickString = (obj, ...keys) => {
  for (const key of keys) {
    if (typeof obj?.[key] === 'string') return obj[key];
  }
  return undefined;
};

export function normalizeServeTool(part) {
  const rawName = String(part?.tool || '').trim();
  const mapped = TOOL_NAMES[rawName.toLowerCase()] || rawName || 'Tool';
  const input = part?.state?.input && typeof part.state.input === 'object' ? part.state.input : {};
  const out = {};
  const set = (key, value) => {
    if (value !== undefined) out[key] = value;
  };
  set('file_path', pickString(input, 'file_path', 'filePath', 'filepath', 'path'));
  if (mapped === 'Edit') {
    set('old_string', pickString(input, 'old_string', 'oldString'));
    set('new_string', pickString(input, 'new_string', 'newString'));
  } else if (mapped === 'MultiEdit' && Array.isArray(input.edits)) {
    out.edits = input.edits.map((e) => ({
      old_string: pickString(e, 'old_string', 'oldString') ?? '',
      new_string: pickString(e, 'new_string', 'newString') ?? '',
    }));
  } else if (mapped === 'Write') {
    set('content', pickString(input, 'content'));
  } else if (mapped === 'Bash' || mapped === 'PowerShell') {
    set('command', pickString(input, 'command'));
    set('description', pickString(input, 'description'));
  } else if (mapped === 'Grep' || mapped === 'Glob') {
    set('pattern', pickString(input, 'pattern'));
  } else if (mapped === 'WebFetch' || mapped === 'WebSearch') {
    set('url', pickString(input, 'url'));
    set('query', pickString(input, 'query'));
  } else if (mapped === 'Task') {
    set('description', pickString(input, 'description'));
    set('subagent_type', pickString(input, 'subagent_type', 'subagentType'));
  }
  const hasNormalized = Object.keys(out).length > 0;
  return {
    name: mapped,
    input: hasNormalized ? out : input,
  };
}

const num = (value) => {
  const n = value == null || value === '' ? NaN : Number(value);
  return Number.isFinite(n) ? n : null;
};

const cleanText = (value) => (typeof value === 'string' ? value.trim() : '');

export function parseServeProviders(data) {
  const models = [];
  const skipped = [];
  for (const provider of Array.isArray(data?.providers) ? data.providers : []) {
    if (provider?.status && provider.status !== 'available') {
      const ids =
        provider.models && typeof provider.models === 'object'
          ? Object.entries(provider.models).map(([k, info]) => cleanText(info?.id) || cleanText(k))
          : [];
      skipped.push({
        id: cleanText(provider.id) || '?',
        status: cleanText(provider.status),
        models: ids.length,
      });
      continue;
    }
    const map = provider?.models && typeof provider.models === 'object' ? provider.models : {};
    for (const [key, info] of Object.entries(map)) {
      const id = cleanText(info?.id) || cleanText(key);
      const providerId = cleanText(provider?.id);
      const group = cleanText(info?.group || info?.groupId) || cleanText(provider?.group || provider?.groupId);
      const providerKey = group ? `${providerId}/${group}` : providerId;
      if (!id || id === 'default') continue;
      if (models.some((m) => m.id.toLowerCase() === id.toLowerCase() && m.provider === providerKey)) continue;
      models.push({
        id,
        label: cleanText(info?.display_name) || id,
        provider: providerKey,
        providerId,
        providerLabel: [cleanText(provider?.display_name || provider?.name) || providerId, group].filter(Boolean).join(' / '),
        contextWindow: num(info?.max_context_tokens),
        thinking: typeof info?.supports_thinking === 'boolean' ? info.supports_thinking : null,
        load: cleanText(info?.load),
      });
    }
  }
  const credit = (Array.isArray(data?.creditUsage?.quotas) ? data.creditUsage.quotas : [])
    .map((q) => ({
      type: cleanText(q?.type),
      used: num(q?.used),
      total: num(q?.total),
      remaining: num(q?.remaining),
      resetAt: cleanText(q?.resetAt),
    }))
    .filter((q) => q.type && q.total !== null);
  return { models, credit, skipped };
}

export function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

function httpRequest({ port, token, method = 'GET', pathname, body, timeoutMs = 20_000 }) {
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
  return new Promise((resolve) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: pathname,
        method,
        timeout: timeoutMs,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // Non-JSON response body
          }
          resolve({ status: res.statusCode ?? 0, text, json });
        });
        res.on('error', (error) => resolve({ status: 0, text: error.message, json: null }));
      },
    );
    req.on('timeout', () => req.destroy(new Error('Request timeout')));
    req.on('error', (error) =>
      resolve({ status: 0, text: error.message, json: null, connectError: error.syscall === 'connect' }),
    );
    if (payload) req.write(payload);
    req.end();
  });
}

function runExec(file, args, timeoutMs = 8000) {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: timeoutMs }, (error, stdout) => {
      resolve({ error, stdout: String(stdout || '') });
    });
  });
}

async function killServeProcessTree(pid, token) {
  if (process.platform === 'win32') {
    if (pid) await runExec('taskkill.exe', ['/T', '/F', '/PID', String(pid)]);
    if (/^[a-f0-9]{64}$/i.test(token)) {
      const filter = `CommandLine LIKE '%serve --host 127.0.0.1%' AND CommandLine LIKE '%--token ${token}%' AND Name <> 'powershell.exe'`;
      const script = `Get-CimInstance Win32_Process -Filter "${filter}" | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
      await runExec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);
    }
  } else if (pid) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already exited
    }
  }
}

export async function startServeProcess({
  command,
  baseArgs = [],
  configDir,
  cwd,
  env,
  settingsFile = '',
  readyTimeoutMs = 30_000,
  signal,
}) {
  const port = await findFreePort();
  const token = randomBytes(32).toString('hex');
  const args = [
    ...baseArgs,
    'serve',
    '--host',
    '127.0.0.1',
    '--port',
    String(port),
    '--token',
    token,
    '--config-dir',
    configDir,
    ...(settingsFile ? ['--settings', settingsFile] : []),
  ];

  const proc = spawnCodeAgent(command, args, {
    cwd,
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
    detached: false,
  });

  let exited = false;
  let exitCode = null;
  let stderrTail = '';
  proc.stderr?.setEncoding('utf8');
  proc.stderr?.on('data', (chunk) => {
    stderrTail = (stderrTail + chunk).slice(-2048);
  });
  const exitPromise = new Promise((resolve) => {
    proc.once('exit', (code) => {
      exited = true;
      exitCode = code;
      resolve();
    });
    proc.once('error', (error) => {
      exited = true;
      stderrTail = error?.message || String(error);
      resolve();
    });
  });

  const stop = async () => {
    if (!exited) {
      await killServeProcessTree(proc.pid, token);
      await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 3000))]);
    }
  };

  const deadline = Date.now() + readyTimeoutMs;
  try {
    while (Date.now() < deadline && !exited) {
      signal?.throwIfAborted();
      const health = await httpRequest({ port, token, pathname: HEALTH_PATH, timeoutMs: 2000 });
      if (health.status && health.status < 500) {
        return { port, token, proc, stop };
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error(
      exited
        ? `CodeAgent serve exited early (code ${exitCode}): ${stderrTail.trim()}`.trim()
        : `CodeAgent serve did not become ready within ${readyTimeoutMs}ms`,
    );
  } catch (error) {
    await stop();
    throw error;
  }
}

export function createServeClient({ port, token, cwd, remote = false }) {
  const resolvedCwd = remote ? String(cwd || '') : canonicalDir(cwd);
  const query = `?directory=${encodeURIComponent(resolvedCwd)}`;

  const request = (method, pathname, body, timeoutMs = 20_000) =>
    httpRequest({ port, token, method, pathname, body, timeoutMs });

  async function getProviders() {
    const res = await request('GET', '/api/v2/config/providers', undefined, 10_000);
    if (res.status < 200 || res.status >= 300 || !res.json) {
      return { ok: false, status: res.status, error: res.text || `HTTP ${res.status}` };
    }
    return { ok: true, data: res.json, ...parseServeProviders(res.json) };
  }

  async function getModelQuota(modelId) {
    const res = await request('GET', `/api/v2/model/${encodeURIComponent(modelId)}/quota`, undefined, 8000);
    return res.status === 200 ? res.json : null;
  }

  async function createSession({ title, permissionMode = 'bypassPermissions', model, provider } = {}) {
    const body = {
      ...(title ? { title } : {}),
      permission_mode: permissionMode,
      ...(model && provider ? { model: { providerID: provider, id: model } } : {}),
    };
    const res = await request('POST', `/api/v2/session${query}`, body);
    if (res.status >= 300 || !res.json?.id) {
      throw new Error(`CodeAgent session/create failed: ${res.status} ${res.text.slice(0, 200)}`);
    }
    return res.json;
  }

  async function getSession(sessionId) {
    const res = await request('GET', `/api/v2/session/${encodeURIComponent(sessionId)}${query}`, undefined, 10_000);
    if (res.status >= 300 || !res.json) return null;
    return res.json;
  }

  async function listMessages(sessionId, limit = 200) {
    const ids = new Set();
    let before = '';
    for (let page = 0; page < 10; page++) {
      const path =
        `/api/v2/session/${encodeURIComponent(sessionId)}/message${query}&limit=${limit}` +
        (before ? `&before=${encodeURIComponent(before)}` : '');
      const res = await request('GET', path, undefined, 10_000);
      const rows = Array.isArray(res.json?.data) ? res.json.data : Array.isArray(res.json) ? res.json : null;
      if (res.status >= 300 || !rows) break;
      for (const row of rows) {
        const info = row?.info || row;
        if (info?.id) ids.add(info.id);
      }
      if (rows.length < limit) break;
      const cursor = res.json?.cursor?.previous;
      if (typeof cursor !== 'string' || !cursor || cursor === before) break;
      before = cursor;
    }
    return ids;
  }

  async function promptAsync(sessionId, body) {
    return request(
      'POST',
      `/api/v2/session/${encodeURIComponent(sessionId)}/prompt_async${query}`,
      body,
      30_000,
    );
  }

  async function abort(sessionId) {
    return request('POST', `/api/v2/session/${encodeURIComponent(sessionId)}/abort${query}`, {}, 10_000);
  }

  async function summarize(sessionId, { providerID, modelID, customInstructions } = {}) {
    return request(
      'POST',
      `/api/v2/session/${encodeURIComponent(sessionId)}/summarize${query}`,
      {
        providerID,
        modelID,
        ...(customInstructions ? { customInstructions } : {}),
      },
      120_000,
    );
  }

  async function replyPermission(requestId, reply, message) {
    return request(
      'POST',
      `/api/v1/permission/${encodeURIComponent(requestId)}/reply${query}`,
      {
        reply,
        ...(reply === 'reject' && message ? { message: String(message).slice(0, 2000) } : {}),
      },
      10_000,
    );
  }

  async function rejectQuestion(requestId) {
    return request('POST', `/api/v1/question/${encodeURIComponent(requestId)}/reject${query}`, {}, 10_000);
  }

  function subscribeEvents({ onEvent, onDisconnect, signal }) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let closed = false;
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path: `/api/v2/event${query}`,
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'text/event-stream',
          },
        },
        (res) => {
          req.setTimeout(0);
          if (res.statusCode !== 200) {
            res.resume();
            const err = new Error(`CodeAgent SSE failed: HTTP ${res.statusCode}`);
            if (!settled) {
              settled = true;
              reject(err);
            }
            return;
          }
          let buffer = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            if (closed) return;
            buffer += chunk.replace(/\r\n/g, '\n');
            let idx;
            while ((idx = buffer.indexOf('\n\n')) >= 0) {
              const frame = buffer.slice(0, idx);
              buffer = buffer.slice(idx + 2);
              const data = frame
                .split('\n')
                .filter((line) => line.startsWith('data:'))
                .map((line) => line.slice(5).trim())
                .join('\n');
              if (!data) continue;
              let event;
              try {
                event = JSON.parse(data);
              } catch {
                continue;
              }
              onEvent?.(event);
            }
          });
          const disconnected = (err) => {
            if (closed) return;
            closed = true;
            onDisconnect?.(err || new Error('CodeAgent SSE closed'));
          };
          res.on('error', disconnected);
          res.on('close', () => disconnected());
          if (!settled) {
            settled = true;
            resolve({
              close() {
                closed = true;
                req.destroy();
              },
            });
          }
        },
      );
      req.on('error', (error) => {
        if (!settled) {
          settled = true;
          reject(error);
        } else if (!closed) {
          closed = true;
          onDisconnect?.(error);
        }
      });
      req.setTimeout(20_000, () => req.destroy(new Error('CodeAgent SSE connect timeout')));
      if (signal) {
        const onAbort = () => {
          closed = true;
          req.destroy();
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }
      req.end();
    });
  }

  return {
    cwd: resolvedCwd,
    query,
    request,
    getProviders,
    getModelQuota,
    createSession,
    getSession,
    listMessages,
    promptAsync,
    abort,
    summarize,
    replyPermission,
    rejectQuestion,
    subscribeEvents,
  };
}
