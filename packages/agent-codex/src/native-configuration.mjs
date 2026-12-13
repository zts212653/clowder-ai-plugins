import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import smolToml from './vendor/smol-toml/index.cjs';

const { parse } = smolToml;

const reserved = new Set([
  'ALLUSERSPROFILE', 'APPDATA', 'CODEX_HOME', 'COMSPEC', 'HOME', 'INIT_CWD', 'LOCALAPPDATA', 'PATH', 'PATHEXT',
  'PROGRAMDATA', 'PWD', 'SYSTEMROOT', 'TEMP', 'TMP', 'TMPDIR', 'USERPROFILE',
]);
const present = (value) => typeof value === 'string' && Boolean(value.trim());
const text = (value) => typeof value === 'string' && value.trim().length <= 256 ? value.trim() || undefined : undefined;
const environmentPath = (env, name) => {
  const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === name);
  const value = key ? env[key] : undefined;
  return present(value) ? value : undefined;
};
const endpointFields = [
  'openai_base_url',
  'chatgpt_base_url',
  'experimental_realtime_webrtc_call_base_url',
  'experimental_realtime_ws_base_url',
];
const carrierMetadata = {
  defaultCarrier: 'app_server',
  supportedCarriers: ['app_server', 'cli'],
  supportsNativeTool: { app_server: true, cli: true },
};
const serviceTierMetadata = (native) => ({
  defaultServiceTier: native.configuredServiceTier === 'fast' ? 'fast' : 'standard',
  defaultServiceTierLabel: native.configuredServiceTier === 'fast' ? '极速' : '标准',
});

async function readOptional(path, decode) {
  try {
    const entry = await lstat(path);
    if (!entry.isFile() || entry.nlink !== 1 || entry.size > 1024 * 1024)
      throw new Error('Native configuration file is unavailable');
    await using file = await open(path, 'r');
    const actual = await file.stat();
    if (!actual.isFile() || actual.nlink !== 1 || actual.dev !== entry.dev || actual.ino !== entry.ino ||
      actual.size > 1024 * 1024)
      throw new Error('Native configuration file changed');
    return decode(await file.readFile('utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return {};
  }
}

function codexAuth(raw) {
  if (present(raw.OPENAI_API_KEY) || (raw.auth_mode && raw.auth_mode !== 'chatgpt'))
    return present(raw.OPENAI_API_KEY) ? 'api_key' : undefined;
  if (!present(raw.tokens?.access_token) || !present(raw.tokens?.refresh_token)) return;
  try {
    const claim = JSON.parse(Buffer.from(raw.tokens.id_token.split('.')[1], 'base64url').toString('utf8'))[
      'https://api.openai.com/auth'
    ];
    const user = text(claim.chatgpt_user_id) ?? text(claim.user_id);
    const workspace = text(raw.tokens.account_id) ?? text(claim.chatgpt_account_id);
    if (user && workspace && !claim.chatgpt_account_is_fedramp &&
      (!claim.chatgpt_account_id || claim.chatgpt_account_id === workspace)) return 'oauth';
  } catch {
    // A missing or malformed token establishes no authentication.
  }
}

/** Match the CLI's existing trusted project layers. Project settings cannot select an authentication endpoint. */
function trustedProjectDirectories(cwd, projects, configuredMarkers) {
  if (typeof cwd !== 'string' || !isAbsolute(cwd) || !Object.keys(projects).length) return [];
  const markers = Array.isArray(configuredMarkers) && configuredMarkers.every((marker) => typeof marker === 'string')
    ? configuredMarkers : ['.git'];
  let root = resolve(cwd);
  for (let dir = root; markers.length; dir = dirname(dir)) {
    if (markers.some((marker) => existsSync(join(dir, marker)))) {
      root = dir;
      break;
    }
    if (dirname(dir) === dir) break;
  }
  let repoRoot = root;
  try {
    const git = readFileSync(join(root, '.git'), 'utf8');
    if (git.startsWith('gitdir: ')) {
      const gitDir = resolve(root, git.slice(8).trim());
      const commonDir = resolve(gitDir, readFileSync(join(gitDir, 'commondir'), 'utf8').trim());
      if (basename(commonDir) === '.git') repoRoot = dirname(commonDir);
    }
  } catch {
    // Either a regular repository or a standalone trusted directory.
  }
  const projectKeys = (dir) => {
    try {
      return [dir, realpathSync(dir)];
    } catch {
      return [dir];
    }
  };
  const trusted = (dir) => [...projectKeys(dir), ...projectKeys(root), ...projectKeys(repoRoot)]
    .map((key) => projects[key]?.trust_level)
    .find((level) => level !== undefined) === 'trusted';
  const result = [];
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    if (trusted(dir)) result.push(join(dir, '.codex'));
    if (dir === root || dirname(dir) === dir) break;
  }
  return result.reverse();
}

async function readNativeConfiguration({ includeLaunchEnv = false, cwd } = {}) {
  const env = process.env;
  const home = env.CODEX_HOME?.trim() || join(homedir(), '.codex');
  // A missing optional Windows system policy directory must not fail closed on native state.
  const systemRoot = process.platform === 'win32'
    ? environmentPath(env, 'PROGRAMDATA') ?? environmentPath(env, 'ALLUSERSPROFILE')
    : undefined;
  const systemHome = process.platform === 'win32'
    ? (systemRoot && join(systemRoot, 'OpenAI', 'Codex'))
    : '/etc/codex';
  const readSystem = (name) => systemHome ? readOptional(join(systemHome, name), parse) : {};
  try {
    const [system, user, managed, requirements] = await Promise.all([
      readSystem('config.toml'),
      readOptional(join(home, 'config.toml'), parse),
      readOptional(join(process.platform === 'win32' ? home : systemHome, 'managed_config.toml'), parse),
      readSystem('requirements.toml'),
    ]);
    const profile = managed.profile ?? user.profile ?? system.profile;
    const projects = { ...system.projects, ...user.projects, ...managed.projects };
    const markers = managed.project_root_markers ?? user.project_root_markers ?? system.project_root_markers;
    const projectLayers = await Promise.all(trustedProjectDirectories(cwd, projects, markers)
      .filter((directory) => resolve(directory) !== resolve(home))
      .map(async (directory) => {
        const project = await readOptional(join(directory, 'config.toml'), parse);
        const keys = ['model', 'model_reasoning_effort', 'service_tier', 'cli_auth_credentials_store', 'forced_login_method', 'forced_chatgpt_workspace_id'];
        return Object.fromEntries(keys.filter((key) => Object.hasOwn(project, key)).map((key) => [key, project[key]]));
      }));
    const layers = [
      system, user, system.profiles?.[profile], user.profiles?.[profile],
      ...projectLayers, managed, managed.profiles?.[profile],
    ];
    const config = Object.assign({}, ...layers);
    const configuredModel = text(config.model);
    const configuredEffort = text(config.model_reasoning_effort);
    const configuredServiceTier = text(config.service_tier);
    const id = requirements.model_provider ?? config.model_provider ?? 'openai';
    const store = requirements.cli_auth_credentials_store ?? config.cli_auth_credentials_store ?? 'file';
    const overridden = endpointFields.some((key) => {
      const value = requirements[key] ?? config[key];
      return value && !(key === 'chatgpt_base_url' && value === 'https://chatgpt.com/backend-api/');
    });
    const auth = store === 'file' ? codexAuth(await readOptional(join(home, 'auth.json'), JSON.parse)) : undefined;
    const configMetadata = {
      ...(configuredModel && { configuredModel }),
      ...(configuredEffort && { configuredEffort }),
    };

    if (id === 'openai' && !overridden && !env.OPENAI_BASE_URL?.trim() && !env.OPENAI_API_BASE?.trim() &&
      !Object.hasOwn(requirements.model_providers ?? {}, 'openai')) {
      const allowed = requirements.allowed_login_methods;
      const force = requirements.forced_login_method ?? config.forced_login_method;
      const shellKey = present(env.OPENAI_API_KEY) || present(env.CODEX_API_KEY);
      const oauth = auth === 'oauth' && !shellKey && force !== 'api' &&
        (allowed === undefined || (Array.isArray(allowed) && allowed.includes('chatgpt')));
      const apiKey = (auth === 'api_key' || shellKey) && force !== 'chatgpt' &&
        (allowed === undefined || (Array.isArray(allowed) && allowed.includes('api')));
      return {
        ...configMetadata,
        configuredServiceTier,
        configurationMode: 'native',
        ready: oauth || apiKey,
        officialOAuth: oauth,
        ...(includeLaunchEnv && apiKey && shellKey && { launchEnv: Object.fromEntries(
          ['OPENAI_API_KEY', 'CODEX_API_KEY'].filter((key) => present(env[key])).map((key) => [key, env[key]]),
        ) }),
        nativeAppServer: oauth && (process.platform !== 'win32' ||
          ![system, managed, requirements].some((layer) => Object.keys(layer).length > 0)),
      };
    }

    const managedDefinition = requirements.model_providers ?? {};
    const provider = Object.hasOwn(managedDefinition, id)
      ? managedDefinition[id]
      : Object.assign({}, ...layers.map((layer) => layer?.model_providers?.[id]));
    const url = provider?.base_url ?? (id === 'openai' && (env.OPENAI_BASE_URL || env.OPENAI_API_BASE || config.openai_base_url));
    const endpoint = typeof url === 'string' && URL.canParse(url) ? new URL(url) : undefined;
    const key = provider?.env_key;
    const safeKey = typeof key === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/u.test(key) &&
      !reserved.has(key.toUpperCase()) && !/^(?:CAT_CAFE_|CLOWDER_|NODE_|NPM_|LD_|DYLD_)/iu.test(key);
    const configured = Boolean(endpoint && ['http:', 'https:'].includes(endpoint.protocol) &&
      !endpoint.username && !endpoint.password && (provider?.wire_api === undefined || provider.wire_api === 'responses') &&
      ![config, requirements].some((layer) => layer.forced_login_method === 'chatgpt' || layer.forced_chatgpt_workspace_id) &&
      (requirements.allowed_login_methods === undefined) &&
      (key === undefined || (safeKey && env[key]?.trim())) &&
      (provider?.requires_openai_auth !== true || auth === 'oauth'));
    const launchKeys = safeKey ? [key]
      : id === 'openai' ? ['OPENAI_BASE_URL', 'OPENAI_API_BASE', 'OPENAI_API_KEY', 'CODEX_API_KEY'] : [];
    return {
      ...configMetadata,
      configuredServiceTier,
      configurationMode: 'custom',
      // Only the CLI can use provider-owned authentication. App Server still needs native OAuth.
      ready: configured && id !== 'openai' && id !== 'openai_https' && provider.requires_openai_auth === false &&
        ![config, requirements].some((layer) => layer.forced_login_method && layer.forced_login_method !== 'api'),
      ...(includeLaunchEnv && configured && { launchEnv: Object.fromEntries(
        launchKeys.filter((key) => present(env[key])).map((key) => [key, env[key]]),
      ) }),
    };
  } catch {
    return { ready: false };
  }
}

let pendingConfiguration;
function nativeConfiguration() {
  return pendingConfiguration ??= readNativeConfiguration().finally(() => { pendingConfiguration = undefined; });
}

function serviceTiers(native, model) {
  if (!native.officialOAuth) return [];
  return /^gpt-5\.(4|5|6)(?:$|[-.])/i.test(model ?? '') ? ['standard', 'fast'] : ['standard'];
}

export async function detectCodexNative(context, appServer = false, state) {
  state ??= await context?.nativeRuntime?.inspect?.(context.signal);
  if (!state || state.status !== 'ready' && state.status !== 'login-required') return state;
  const native = await nativeConfiguration();
  context.signal.throwIfAborted();
  const { reason, ...observed } = state;
  const tiers = appServer ? [] : serviceTiers(native, native.configuredModel);
  const ready = appServer ? native.nativeAppServer : native.ready;
  return {
    ...observed,
    status: ready ? 'ready' : 'login-required',
    ...carrierMetadata,
    ...(ready && native.configurationMode === 'custom' && {
      defaultCarrier: 'cli',
      supportsNativeTool: { app_server: false, cli: true },
    }),
    ...(ready && { onboardingEligible: true }),
    ...serviceTierMetadata(native),
    ...(native.configuredModel && { configuredModel: native.configuredModel }),
    ...(native.configuredEffort && { configuredEffort: native.configuredEffort }),
    ...(native.configurationMode && { configurationMode: native.configurationMode }),
    requiresSetup: !ready,
    ...(!ready && {
      setupTarget: native.configurationMode === 'custom' ? 'accounts' : 'inline',
      setupHint: native.configurationMode === 'custom'
        ? '本机 Codex 使用自定义提供方，无法直接用于内置登录成员。请在成员设置中选择独立 API 账号，或恢复官方登录配置后重新检测。'
        : '请在本机完成 Codex 登录（codex login），或在 ~/.codex/config.toml 配置可用的 provider 与模型。',
    }),
    ...(tiers.length && { capabilities: { serviceTiers: tiers } }),
  };
}

export async function codexNativeOptions(input, context, appServer = false) {
  if (input?.account) return { models: [] };
  const native = await nativeConfiguration();
  context?.signal?.throwIfAborted();
  const { configuredModel } = native;
  const tiers = appServer ? [] : serviceTiers(native, text(input?.model) ?? configuredModel);
  const configuredTiers = appServer ? [] : serviceTiers(native, configuredModel);
  const models = configuredModel ? [{
    value: configuredModel,
    label: configuredModel.slice(0, 120),
    ...(configuredTiers.length && { serviceTiers: configuredTiers }),
  }] : [];
  return {
    models,
    ...serviceTierMetadata(native),
    ...(native.configuredModel && { configuredModel: native.configuredModel }),
    ...(native.configuredEffort && { configuredEffort: native.configuredEffort }),
    ...(tiers.length && { serviceTiers: tiers }),
  };
}

/** Re-evaluate the active CLI profile at launch; never use discovery output as authority. */
export async function codexNativeLaunch(preferences, model, cwd, signal) {
  if (preferences?.source !== 'native_tool') return;
  const native = await readNativeConfiguration({ includeLaunchEnv: true, cwd });
  signal.throwIfAborted();
  const requested = preferences.serviceTier;
  const serviceTier = serviceTiers(native, model || native.configuredModel).includes(requested) ? requested : undefined;
  const env = native.launchEnv;
  if (serviceTier || (env && Object.keys(env).length)) {
    return { ...(serviceTier && { serviceTier }), ...(env && Object.keys(env).length && { env }) };
  }
}
