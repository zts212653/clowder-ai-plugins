import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { childEnvironment } from '../../acp-runtime-utils/src/child-environment.mjs';

const exec = promisify(execFile);
export const nativeId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const protectedAuth = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_UNIX_SOCKET', 'ANTHROPIC_PROFILE',
  'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR', 'CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR', 'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST',
  'CLAUDE_CODE_HOST_AUTH_ENV_VAR', 'CLAUDE_CODE_OAUTH_TOKEN_REFRESH_URL',
];
const nativeCredentialSlots = new Set(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL']);

export function isolateMcpEnvironment(servers) {
  const inheritedHostIdentity = Object.fromEntries([
    'CAT_CAFE_CREDENTIAL_FILE', 'CAT_CAFE_NATIVE_TURN_CREDENTIAL_FILE', 'CAT_CAFE_NATIVE_CONNECTION_ID',
    'CAT_CAFE_INVOCATION_ID', 'CAT_CAFE_CALLBACK_TOKEN', 'CAT_CAFE_API_URL', 'CAT_CAFE_DATA_DIR',
    'ALLOWED_WORKSPACE_DIRS',
  ].map((key) => [key, '']));
  return Object.fromEntries(Object.entries(servers).map(([name, server]) => [
    name,
    typeof server.command === 'string'
      ? { ...server, env: { ...inheritedHostIdentity, ...server.env } }
      : server,
  ]));
}

async function readLocalFile(path) {
  const stat = await lstat(path).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1 || await realpath(path) !== path)
    throw new Error('Claude profile file is not physical');
  return readFile(path, 'utf8');
}

export async function readPrintIdentity({ nativeSessionId, profileHome, instructions }) {
  const fingerprint = createHash('sha256').update(instructions).digest('hex');
  const identityRoot = join(profileHome, 'identity-fingerprints');
  let saved;
  if (nativeSessionId) {
    if (!nativeId.test(nativeSessionId)) return { status: 'unavailable' };
    saved = await readLocalFile(join(identityRoot, nativeSessionId));
    if (saved !== undefined && saved !== fingerprint)
      return { status: /^[a-f0-9]{64}$/.test(saved) ? 'stale' : 'unavailable' };
  }
  return {
    status: 'ready',
    async remember(id) {
      if (saved !== undefined) return;
      await mkdir(identityRoot, { recursive: true, mode: 0o700 });
      if (!(await lstat(identityRoot)).isDirectory() || await realpath(identityRoot) !== identityRoot)
        throw new Error('Claude identity directory is not physical');
      const file = join(identityRoot, id);
      await writeFile(file, fingerprint, { mode: 0o600, flag: 'wx' }).catch(async (error) => {
        if (error.code !== 'EEXIST' || await readLocalFile(file) !== fingerprint) throw error;
      });
      saved = fingerprint;
    },
  };
}

function settingsDocument(value) {
  const doc = value === undefined ? {} : JSON.parse(value);
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('Claude settings are invalid');
  if (doc.env && typeof doc.env === 'object' && Object.hasOwn(doc.env, 'CLAUDE_CODE_OAUTH_TOKEN'))
    throw new Error('Claude settings override the selected subscription');
  return doc;
}

export function withCompactionHook(settings, hook) {
  if (!hook || settings.disableAllHooks) return settings;
  const existing = settings.hooks ?? {};
  const quote = (value) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
  const command = quote(process.execPath) + ' ' + quote(hook.script);
  return {
    ...settings,
    hooks: {
      ...existing,
      PreCompact: [
        ...(Array.isArray(existing.PreCompact) ? existing.PreCompact : []),
        { matcher: 'manual|auto', hooks: [{ type: 'command', command: command + ' pre', statusMessage: 'F24: Saving session state...' }] },
      ],
      SessionStart: [
        ...(Array.isArray(existing.SessionStart) ? existing.SessionStart : []),
        { matcher: 'compact', hooks: [{ type: 'command', command: command + ' post', statusMessage: 'F296: Restoring context...' }] },
      ],
    },
  };
}

export async function printSettings(launch, sources) {
  const overlay = launch.readOnly ? '{"disableAllHooks":true}'
    : launch.compactionHook ? JSON.stringify(withCompactionHook(settingsDocument(launch.settingsDocument), launch.compactionHook))
    : launch.settingsDocument;
  if (launch.accountMode !== 'oauth') return overlay;
  const doc = settingsDocument(overlay);
  if (sources.includes('user')) settingsDocument(await readLocalFile(join(launch.profileHome, 'settings.json')));
  if (sources.includes('project')) settingsDocument(await readLocalFile(join(launch.workspace, '.claude/settings.json')));
  if (sources.includes('local')) {
    const roots = new Set([launch.workspace]);
    try {
      const { stdout } = await exec(
        'git',
        ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'],
        { cwd: launch.workspace, encoding: 'utf8', timeout: 3000, maxBuffer: 64 * 1024 },
      );
      const [project, commonDir] = stdout.trim().split(/\r?\n/);
      if (project) roots.add(await realpath(project));
      if (commonDir && basename(commonDir) === '.git') roots.add(await realpath(dirname(commonDir)));
    } catch (error) {
      if (!/not a git repository/i.test(error.stderr ?? '')) throw error;
    }
    for (const root of roots) settingsDocument(await readLocalFile(join(root, '.claude/settings.local.json')));
  }
  return JSON.stringify({
    ...doc,
    apiKeyHelper: '',
    env: { ...doc.env, ...Object.fromEntries(protectedAuth.map((key) => [key, ''])) },
  });
}

export function printEnvironment(launch, inherited) {
  const env = { ...childEnvironment(inherited), DISABLE_TELEMETRY: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
  delete env.AGENT_ADAPTER_INPUT_FILE;
  if (launch.gitBashPath) env.CLAUDE_CODE_GIT_BASH_PATH = launch.gitBashPath;
  if (launch.accountMode === 'native') {
    env.HOME = launch.hostHome;
    env.USERPROFILE = launch.hostHome;
    env.CLAUDE_CONFIG_DIR = launch.nativeEnvironment?.CLAUDE_CONFIG_DIR ?? join(launch.hostHome, '.claude');
    if (process.platform === 'win32') {
      env.APPDATA = join(launch.hostHome, 'AppData', 'Roaming');
      env.LOCALAPPDATA = join(launch.hostHome, 'AppData', 'Local');
    }
    for (const key of protectedAuth) {
      if (launch.readOnly || !nativeCredentialSlots.has(key)) delete env[key];
    }
    delete env.CLAUDE_CODE_OAUTH_TOKEN;
  } else {
    env.CLAUDE_CONFIG_DIR = launch.profileHome;
    if (launch.accountMode === 'oauth') {
      if (!/^sk-ant-oat01-[A-Za-z0-9_-]{8,4096}$/.test(env.CLAUDE_CODE_OAUTH_TOKEN ?? ''))
        throw new Error('Claude subscription is unavailable');
      for (const key of protectedAuth) delete env[key];
    } else {
      if (!env.ANTHROPIC_API_KEY) throw new Error('Claude gateway is unavailable');
      env.ANTHROPIC_BASE_URL ??= 'https://api.anthropic.com';
      const endpoint = new URL(env.ANTHROPIC_BASE_URL);
      const local = ['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname);
      if ((endpoint.protocol !== 'https:' && !(local && endpoint.protocol === 'http:')) ||
          endpoint.username || endpoint.password || endpoint.search || endpoint.hash)
        throw new Error('Claude gateway address is unavailable');
      if (local) env.NO_PROXY = '127.0.0.1,localhost,::1';
      env.ANTHROPIC_BASE_URL = env.ANTHROPIC_BASE_URL.replace(/\/v1\/?$/, '');
      delete env.CLAUDE_CODE_OAUTH_TOKEN;
      if (launch.model && !launch.model.startsWith('claude-')) {
        env.ANTHROPIC_MODEL = launch.model;
        const cliOwnsWindow = /claude-|^(?:default|best|fable|opus(?:plan)?|sonnet|haiku)$|\[1m\]/i.test(launch.model);
        if (Number.isSafeInteger(launch.contextWindowTokens) && launch.contextWindowTokens > 0 && !cliOwnsWindow)
          env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(launch.contextWindowTokens);
      }
    }
  }
  if (launch.readOnly) env.CAT_CAFE_READONLY = 'true';
  else if (launch.credentialFile) env.CAT_CAFE_CREDENTIAL_FILE = launch.credentialFile;
  if (!launch.readOnly && launch.compactionHook) {
    env.CAT_CAFE_INVOCATION_ID = launch.invocationId;
    env.CAT_CAFE_API_URL = launch.compactionHook.apiUrl;
    env.CLOWDER_HOOK_PRODUCT_NAME = launch.compactionHook.productName;
  }
  return env;
}
