import { spawn } from 'node:child_process';
import { forwardNativeDiagnostics, prepareNativeDiagnostics } from './native-served-model.mjs';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const nativeId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const completionGraceMs = 5_000;

const write = (value) => new Promise((resolve, reject) => {
  process.stdout.write(JSON.stringify(value) + '\n', (error) => error ? reject(error) : resolve());
});

function toml(value) {
  if (Array.isArray(value)) return '[' + value.map(toml).join(',') + ']';
  if (value && typeof value === 'object')
    return '{' + Object.entries(value).map(([key, entry]) => JSON.stringify(key) + '=' + toml(entry)).join(',') + '}';
  return JSON.stringify(value);
}

async function dispatch(launch) {
  const { workspace, profileHome, nativeSessionId, model, readOnly, nativePolicy } = launch;
  const apiKeyMode = launch.accountMode === 'api_key';
  const oauthMode = launch.accountMode === 'oauth';
  const endpoint = process.env.OPENAI_BASE_URL;
  const tools = readOnly ? {} : launch.mcpConfiguration?.mcpServers ?? {};
  const env = {
    ...process.env,
    HOME: apiKeyMode ? dirname(profileHome) : launch.hostHome,
    USERPROFILE: apiKeyMode ? dirname(profileHome) : launch.hostHome,
    CODEX_HOME: profileHome,
    ...(launch.accountDatabasePath && { CODEX_SQLITE_HOME: launch.accountDatabasePath }),
  };
  delete env.AGENT_ADAPTER_INPUT_FILE;
  delete env.OPENAI_BASE_URL;
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']) {
    if (process.platform !== 'win32' && env[name]) env[name.toLowerCase()] = env[name];
  }

  const args = nativeSessionId ? ['exec', 'resume', nativeSessionId] : ['exec'];
  args.push('--json', '--skip-git-repo-check');
  const config = (key, value) => args.push('--config', key + '=' + toml(value));
  if (readOnly) {
    args.push('--ignore-user-config', '--disable', 'hooks', '--disable', 'plugins', '--disable', 'apps');
    config('sandbox_mode', 'read-only');
    config('approval_policy', 'never');
    config('features.shell_tool', false);
    config('web_search', 'disabled');
  } else {
    config('sandbox_mode', nativePolicy?.sandboxMode ?? 'danger-full-access');
    config('approval_policy', nativePolicy?.approvalPolicy ?? 'never');
    config('features.plugins', false);
  }
  if (readOnly) {
    config('mcp_servers', {});
  } else if (launch.mcpConfiguration) {
    config('mcp_servers.cat-cafe', { command: 'echo', args: ['legacy-shim'], enabled: false });
    for (const [name, server] of Object.entries(launch.mcpConfiguration.suppressedServers ?? {})) {
      config('mcp_servers.' + JSON.stringify(name), server.url
        ? { url: server.url, enabled: false }
        : { command: 'echo', args: ['disabled-shim'], enabled: false });
    }
    for (const [index, [name, server]] of Object.entries(tools).entries()) {
      const key = 'mcp_servers.' + JSON.stringify(name);
      if (server.enabled === false) continue;
      if (server.url) {
        const envHeaders = Object.fromEntries(Object.entries(server.headers ?? {}).map(([name, value], header) => {
          const slot = 'CLOWDER_CODEX_MCP_' + index + '_' + header;
          env[slot] = value;
          return [name, slot];
        }));
        config(key, {
          url: server.url,
          enabled: true,
          ...(Object.keys(envHeaders).length && { env_http_headers: envHeaders }),
        });
      } else if (server.command) {
        const path = join(launch.runHome, 'mcp-' + index + '.json');
        await writeFile(path, JSON.stringify({
          command: server.command, args: server.args, cwd: server.cwd, env: server.env,
        }), { mode: 0o600, flag: 'wx' });
        config(key, {
          command: process.execPath,
          args: [fileURLToPath(new URL('./exec-mcp.mjs', import.meta.url)), path],
          enabled: true,
          ...(server.env?.CAT_CAFE_CREDENTIAL_FILE && { default_tools_approval_mode: 'approve' }),
        });
      }
    }
  }
  config('developer_instructions', launch.instructions);
  const effort = launch.nativeReasoningEffort;
  if (effort) config('model_reasoning_effort', effort);
  const window = launch.contextWindowTokens;
  if (window > 0) {
    config('model_context_window', window);
    if (launch.autoCompactTokenLimit > 0) config('model_auto_compact_token_limit', launch.autoCompactTokenLimit);
  }
  const catalogText = await readFile(new URL('../assets/exec-model-catalog.json', import.meta.url), 'utf8');
  const catalog = JSON.parse(catalogText);
  const slug = model?.split('/').at(-1)?.trim().toLowerCase();
  if (catalog.models.some((entry) => entry.slug === slug)) {
    const content = window > 0 ? JSON.stringify({
      models: catalog.models.map((entry) => ({ ...entry, context_window: window, max_context_window: window })),
    }) : catalogText;
    const path = join(launch.runHome, 'model-catalog.json');
    await writeFile(path, content, { mode: 0o600, flag: 'wx' });
    config('model_catalog_json', path);
  }
  if (apiKeyMode) {
    if (!endpoint || !env.OPENAI_API_KEY) throw new Error('Codex API account is unavailable');
    config('model_provider', 'custom');
    config('model_providers.custom.name', 'Custom API Key');
    config('model_providers.custom.base_url', endpoint);
    config('model_providers.custom.wire_api', 'responses');
    config('model_providers.custom.env_key', 'OPENAI_API_KEY');
    config('model_providers.custom.requires_openai_auth', false);
    const host = new URL(endpoint).hostname;
    if (['localhost', '127.0.0.1', '[::1]'].includes(host)) {
      config('features.respect_system_proxy', false);
      const noProxy = [...new Set([
        ...(env.NO_PROXY ?? '').split(',').map((value) => value.trim()).filter(Boolean),
        'localhost', '127.0.0.1', '::1',
      ])].join(',');
      env.NO_PROXY = noProxy;
      if (process.platform !== 'win32') env.no_proxy = noProxy;
    }
  } else if (oauthMode) {
    config('model_provider', 'openai');
    config('forced_login_method', 'chatgpt');
    config('cli_auth_credentials_store', 'file');
    if (launch.accountWorkspaceId) config('forced_chatgpt_workspace_id', launch.accountWorkspaceId);
  }
  if (model) {
    if (apiKeyMode) config('model', model);
    else args.push('--model', model);
  }
  for (const path of launch.messageImagePaths ?? []) {
    if (/\.svg$/i.test(path)) throw new Error('Codex CLI requires a raster image');
    args.push('--image', path);
  }
  args.push('--', '-');
  await write({
    kind: 'prepared',
    instructions: launch.instructions,
    declaredServerNames: Object.entries(tools).flatMap(([name, server]) => server.enabled !== false && (server.command || server.url) ? [name] : []),
  });

  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const { text } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (text !== launch.prompt) throw new Error('Codex turn prompt is unavailable');
  const observe = prepareNativeDiagnostics(env);
  const child = spawn(launch.command, [...launch.args, ...args], { cwd: workspace, env, windowsHide: true });
  const closed = once(child, 'close');
  void closed.catch(() => undefined);
  child.stdin.on('error', () => {});
  child.stdin.end(text);
  const diagnostics = forwardNativeDiagnostics(child.stderr, 'exec', observe);
  void diagnostics.catch(() => undefined);
  let acceptedSession;
  let acceptedTurn;
  let started = false;
  let completed = false;
  let ambiguous = false;
  let drain;
  let drained = false;
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      if (!line.trim()) continue;
      let value;
      try {
        value = JSON.parse(line);
      } catch {
        continue;
      }
      if (value?.type === 'thread.started' && nativeId.test(value.thread_id)) {
        ambiguous ||= acceptedSession !== undefined || (nativeSessionId !== undefined && value.thread_id !== nativeSessionId);
        acceptedSession = value.thread_id;
      } else if (value?.type === 'turn.started') {
        ambiguous ||= started || completed || !acceptedSession;
        started = true;
        acceptedTurn = value.turn_id;
      } else if (value?.type === 'turn.completed') {
        ambiguous ||= !started || completed ||
          (value.thread_id !== undefined && value.thread_id !== acceptedSession) ||
          (acceptedTurn !== undefined && value.turn_id !== undefined && value.turn_id !== acceptedTurn);
        completed = true;
        if (!ambiguous) drain = setTimeout(() => { drained = child.kill(); }, completionGraceMs);
      } else if (value?.type === 'turn.failed') {
        ambiguous = true;
      }
      await write({ kind: 'record', value });
    }
    const [code] = await closed;
    await diagnostics;
    if ((code === 0 || drained) && completed && !ambiguous) await write({ kind: 'completed' });
    process.exitCode = drained && !ambiguous ? 0 : (code ?? 1);
  } finally {
    clearTimeout(drain);
  }
}

try {
  await dispatch(JSON.parse(await readFile(process.env.AGENT_ADAPTER_INPUT_FILE, 'utf8')));
} catch {
  process.stderr.write('Codex could not prepare or run the admitted CLI turn.\n');
  process.exitCode = 1;
}
