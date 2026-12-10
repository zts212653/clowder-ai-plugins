import { spawn } from 'node:child_process';
import { forwardNativeDiagnostics, prepareNativeDiagnostics } from './native-served-model.mjs';
import { once } from 'node:events';
import { constants } from 'node:fs';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { applyScopedExecPolicy } from './scoped-exec-policy.mjs';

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
  const scoped = launch.scopedMemberMcp;
  const tools = scoped ? { [scoped.name]: scoped } : readOnly ? {} : launch.mcpConfiguration?.mcpServers ?? {};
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

  if (scoped) {
    if (nativeSessionId || (!apiKeyMode && !oauthMode)) throw new Error('Codex scoped session is unavailable');
    const home = join(launch.runHome, 'home');
    const scratch = join(launch.runHome, 'tmp');
    await Promise.all([mkdir(home, { mode: 0o700 }), mkdir(scratch, { mode: 0o700 })]);
    Object.assign(env, {
      HOME: home, USERPROFILE: home, CODEX_SQLITE_HOME: profileHome,
      TEMP: scratch, TMP: scratch, TMPDIR: scratch,
      PATH: [dirname(process.execPath), ...(process.platform === 'win32'
        ? (env.SystemRoot ? [join(env.SystemRoot, 'System32')] : []) : ['/usr/bin', '/bin'])].join(delimiter),
    });
    if (oauthMode) {
      if (!launch.accountCredentialFile) throw new Error('Codex OAuth account is unavailable');
      await copyFile(launch.accountCredentialFile, join(profileHome, 'auth.json'), constants.COPYFILE_EXCL);
    }
  }
  const args = nativeSessionId ? ['exec', 'resume', nativeSessionId] : ['exec'];
  args.push('--json', '--skip-git-repo-check');
  const config = (key, value) => args.push('--config', key + '=' + toml(value));
  if (scoped) {
    applyScopedExecPolicy(args, config);
  } else if (readOnly) {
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
  } else if (scoped || launch.mcpConfiguration) {
    if (!scoped) config('mcp_servers.cat-cafe', { command: 'echo', args: ['legacy-shim'], enabled: false });
    for (const [name, server] of Object.entries(launch.mcpConfiguration?.suppressedServers ?? {})) {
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
        const serverEnv = scoped ? Object.fromEntries(Object.entries(server.env).filter(
          ([name]) => !/^(?:CODEX|OPENAI)_/i.test(name),
        )) : server.env;
        if (scoped) {
          const home = join(launch.runHome, 'mcp-home');
          await mkdir(home, { mode: 0o700 });
          Object.assign(serverEnv, { HOME: home, USERPROFILE: home, PATH: env.PATH, TMPDIR: env.TMPDIR });
        }
        await writeFile(path, JSON.stringify({
          command: server.command, args: server.args, cwd: server.cwd, env: serverEnv,
        }), { mode: 0o600, flag: 'wx' });
        const definition = {
          command: process.execPath,
          args: [fileURLToPath(new URL('./exec-mcp.mjs', import.meta.url)), path],
          enabled: true,
          ...(server.env?.CAT_CAFE_CREDENTIAL_FILE && { default_tools_approval_mode: 'approve' }),
        };
        if (scoped) config('mcp_servers', { [name]: definition });
        else config(key, definition);
      }
    }
  }
  config('developer_instructions', launch.instructions);
  const effort = launch.nativeReasoningEffort;
  if (effort) config('model_reasoning_effort', effort);
  if (launch.serviceTier) config('service_tier', launch.serviceTier === 'standard' ? 'default' : launch.serviceTier);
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
    const headers = Object.fromEntries([
      ['OpenAI-Organization', 'OPENAI_ORGANIZATION'], ['OpenAI-Project', 'OPENAI_PROJECT'],
    ].filter(([, slot]) => env[slot]));
    if (Object.keys(headers).length) config('model_providers.custom.env_http_headers', headers);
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
    if (scoped && nativePolicy?.oauthTransport === 'https') {
      config('model_provider', 'openai_https');
      config('model_providers.openai_https.name', 'OpenAI');
      config('model_providers.openai_https.wire_api', 'responses');
      config('model_providers.openai_https.requires_openai_auth', true);
      config('model_providers.openai_https.supports_websockets', false);
    } else {
      config('model_provider', 'openai');
    }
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
