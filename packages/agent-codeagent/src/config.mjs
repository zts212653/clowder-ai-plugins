import { spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';

export const DEFAULT_COMMAND = 'codeagent';
export const LEGACY_COMMAND = 'cac';
export const CONFIG_DIR_ENV = 'CODEAGENT3_CONFIG_DIR';
export const STATE_FILE = '.cac.json';
const CREDENTIALS_FILE = '.credentials.json';
const AUTH_TOKEN_ENV = 'CODEAGENT3_X_AUTH_TOKEN';
const LAUNCHER_PID_ENV = 'CODEAGENT3_LAUNCHER_PID';
const HUB_ENV = /^CODEAGENT_HUB_/i;
const CLI_EXE = 'codeagentcli.exe';
const VERSION_DIR = /^\d[0-9A-Za-z._+-]{0,60}$/;

function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function readJsonSafe(file) {
  try {
    const raw = readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function isPlainFile(file) {
  try {
    const stat = lstatSync(file);
    return stat.isFile() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

function isPlainDir(dir) {
  try {
    const stat = lstatSync(dir);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

function compareVersionsDesc(a, b) {
  const parts = (name) => String(name).split(/[.\-_]/).map((p) => (/^\d+$/.test(p) ? Number(p) : -1));
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const diff = (y[i] ?? -1) - (x[i] ?? -1);
    if (diff) return diff;
  }
  return 0;
}

/** Resolve Windows 8.3 short paths / symlinks to real long path for CodeAgent serve SSE routing. */
export function canonicalDir(dir) {
  const resolved = resolve(String(dir || ''));
  if (process.platform === 'win32' && /^[\\/]{2}/.test(resolved)) return resolved;
  try {
    return (realpathSync.native || realpathSync)(resolved);
  } catch {
    return resolved;
  }
}

export function resolveHostHome(input = {}, env = process.env) {
  return cleanString(input.hostHome) || cleanString(env.USERPROFILE) || cleanString(env.HOME) || homedir();
}

export function resolveConfigDir(input = {}, env = process.env) {
  const hostHome = resolveHostHome(input, env);
  const override = cleanString(input.nativeEnvironment?.[CONFIG_DIR_ENV]) || cleanString(env[CONFIG_DIR_ENV]);
  return override ? resolve(override) : resolve(join(hostHome, '.cac'));
}

const PROFILE_CACHE_DIRS = {
  APPDATA: ['AppData', 'Roaming'],
  LOCALAPPDATA: ['AppData', 'Local'],
  XDG_CONFIG_HOME: ['.config'],
  XDG_DATA_HOME: ['.local', 'share'],
  XDG_CACHE_HOME: ['.cache'],
};

function cacheKeyApplies(key) {
  return process.platform === 'win32' || (key !== 'APPDATA' && key !== 'LOCALAPPDATA');
}

function insideRoot(root, value) {
  const path = relative(root, value);
  return path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

/** Pin the five profile cache variables to a private/shadow home, as the Host pins them to input.profileHome. */
export function applyProfileCaches(env, home) {
  const value = cleanString(home);
  if (!value) return env;
  for (const key of Object.keys(PROFILE_CACHE_DIRS)) {
    if (cacheKeyApplies(key)) env[key] = value;
  }
  return env;
}

/**
 * Host starts the helper with HOME/USERPROFILE and the five profile cache variables all equal to
 * input.profileHome. Its input descriptor lives in a separate input-only runHome. A real CLI
 * child instead uses the durable user home, so restore only cache values that still live under
 * the helper profile or run home. Cache locations the operator set outside those roots are kept
 * verbatim.
 */
export function restoreProfileCaches(env, input, hostHome = cleanString(input.hostHome)) {
  const host = cleanString(hostHome);
  const roots = [cleanString(input.profileHome), cleanString(input.runHome)].filter(Boolean);
  if (!host || !roots.length) return env;
  for (const [key, parts] of Object.entries(PROFILE_CACHE_DIRS)) {
    if (!env[key] || !cacheKeyApplies(key)) continue;
    if (!roots.some((root) => insideRoot(root, env[key]))) continue;
    env[key] = join(host, ...parts);
  }
  return env;
}

/**
 * Whether the config directory selected for this child holds usable local login material.
 * Parse only credential metadata; never return or log token values. A marker, an empty object,
 * or a non-empty file without a real auth entry is not enough. An idaas token past its expiry is
 * still usable when an mtoken lets CodeAgent renew it, matching the pooled account state.
 */
export function hasUsableProfileLogin(configDir, now = Date.now()) {
  const dir = cleanString(configDir);
  if (!dir) return false;
  const credentials = readJsonSafe(join(dir, CREDENTIALS_FILE));
  if (!credentials) return false;
  const keys = Object.keys(credentials).filter(
    (key) => credentials[key] && typeof credentials[key] === 'object',
  );
  // CodeAgent's own login entries take precedence over the lowercase legacy spelling;
  // a bare claudeAiOauth file is not a CodeAgent login.
  const key =
    keys.find((name) => /OAuth$/.test(name)) ||
    keys.find((name) => /oauth$/i.test(name) && name !== 'claudeAiOauth') ||
    '';
  if (!key) return false;
  const entry = credentials[key];
  const method =
    key === 'idaasOAuth' ? 'idaas' : key === 'devUCOAuth' ? 'devuc' : key.replace(/oauth$/i, '');
  const material = ['xAuthToken', 'accessToken', ...(key.toLowerCase() === 'devucoauth' ? ['refreshToken'] : [])];
  if (!material.some((name) => typeof entry[name] === 'string' && !!entry[name].trim())) return false;
  const expiresAt = Number(entry.xAuthExpires || entry.expiresAt) || null;
  const renewable = typeof entry.mtoken === 'string' && !!entry.mtoken.trim();
  if (method === 'idaas' && expiresAt && expiresAt <= now && !renewable) return false;
  return true;
}

/**
 * Harden a child environment copy. Hub session/launcher markers would let hooks of the child
 * impersonate the parent session, so every case variant is removed. The host auth override is
 * dropped only when the selected profile can really log in; environment-only login, a missing
 * config directory, or expired non-renewable credentials keep it.
 */
export function prepareChildLaunchEnv(env, configDir) {
  for (const key of Object.keys(env)) {
    if (HUB_ENV.test(key) || key.toUpperCase() === LAUNCHER_PID_ENV) delete env[key];
  }
  const tokenKeys = Object.keys(env).filter((key) => key.toUpperCase() === AUTH_TOKEN_ENV);
  if (tokenKeys.length && hasUsableProfileLogin(configDir)) {
    for (const key of tokenKeys) delete env[key];
  }
  return env;
}

/**
 * CLI child environment. The helper starts with input.profileHome as HOME/USERPROFILE and all
 * profile cache variables; a real CLI child uses the durable host profile instead. Shadow probes
 * pin HOME and the caches to the isolated shadow home and never open the durable user profile.
 * Pin the config directory the adapter reads, keep helper plumbing out of the agent, and leave
 * operator options such as NODE_OPTIONS untouched. `home` overrides the profile only for the
 * isolated catalog probe.
 */
export function buildCliChildEnv(input = {}, { baseEnv = process.env, home = '' } = {}) {
  const env = { ...baseEnv };
  delete env.AGENT_ADAPTER_INPUT_FILE;
  const hostHome = cleanString(home) || resolveHostHome(input, baseEnv);
  env.HOME = hostHome;
  env.USERPROFILE = hostHome;
  if (cleanString(home)) applyProfileCaches(env, hostHome);
  else restoreProfileCaches(env, input, hostHome);
  env[CONFIG_DIR_ENV] = resolveConfigDir(input, baseEnv);
  return prepareChildLaunchEnv(env, env[CONFIG_DIR_ENV]);
}

export function projectSlugsFor(cwd) {
  const resolved = resolve(String(cwd || ''));
  const real = canonicalDir(resolved);
  const slugs = [];
  for (const dir of new Set([resolved, real])) {
    slugs.push(dir.replace(/[^\p{L}\p{N}]/gu, '-'));
    slugs.push(dir.replace(/[^A-Za-z0-9]/g, '-'));
  }
  return [...new Set(slugs)];
}

/** Detect Electron IDE wrapper shells (e.g. bin/codeagent.cmd beside CodeAgent.exe or resources/app.asar) so CLI discovery skips them. */
export function isIdeShell(filePath) {
  const file = cleanString(filePath);
  if (!file || !isAbsolute(file)) return false;
  const dir = dirname(file);
  const base = basename(file).toLowerCase();
  if (!/^(?:codeagent|cac)(?:\.(?:cmd|bat|exe))?$/.test(base)) return false;
  const parent = dirname(dir);
  const candidates = [
    join(dir, 'resources', 'app.asar'),
    join(parent, 'resources', 'app.asar'),
    join(parent, 'CodeAgent.exe'),
    join(dir, 'CodeAgent.exe'),
  ];
  // On case-insensitive filesystems a standalone CLI also matches the IDE executable name.
  return candidates.some((candidate) => relative(file, candidate) !== '' && existsSync(candidate));
}

function cliUsable(bin, newLayout = false) {
  const file = join(bin, CLI_EXE);
  if (!isPlainFile(file)) return '';
  const needsManifest = newLayout || isPlainDir(join(bin, 'app'));
  if (needsManifest && !isPlainFile(join(bin, 'app', 'manifest.json'))) return '';
  return file;
}

/** Resolve versioned (1.2616+ versions/<ver>/bin/codeagentcli.exe) or flat (bin/codeagentcli.exe) layout. */
export function resolveCodeAgentCliInRoot(root) {
  const dir = cleanString(root);
  if (!dir || !isPlainDir(dir)) return '';
  const versionsDir = join(dir, 'versions');
  const current = readJsonSafe(join(dir, 'current.json'));
  const currentVer = cleanString(current?.version || current?.current);
  const newLayout = Boolean(current || isPlainDir(versionsDir));
  if (currentVer && VERSION_DIR.test(currentVer)) {
    const file = cliUsable(join(versionsDir, currentVer, 'bin'), true);
    if (file) return file;
  }
  if (isPlainDir(versionsDir)) {
    try {
      const entries = readdirSync(versionsDir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.isSymbolicLink() && VERSION_DIR.test(e.name))
        .map((e) => e.name)
        .sort(compareVersionsDesc);
      for (const ver of entries) {
        const file = cliUsable(join(versionsDir, ver, 'bin'), true);
        if (file) return file;
      }
    } catch {
      // Ignore unreadable versions dir
    }
  }
  if (!newLayout) return cliUsable(join(dir, 'bin'), false);
  return '';
}

export function installRootOf(fileOrDir) {
  let clean = cleanString(fileOrDir).replace(/^"|"$/g, '').replace(/[\\/]+$/, '');
  if (!clean) return '';
  if (basename(clean).toLowerCase() === CLI_EXE) clean = dirname(clean);
  if (basename(clean).toLowerCase() === 'bin') clean = dirname(clean);
  if (basename(dirname(clean)).toLowerCase() === 'versions') return dirname(dirname(clean));
  return clean;
}

export function resolveCommandFile(command, env = process.env, { skipIde = true } = {}) {
  const target = cleanString(command);
  if (!target) return '';
  const isRegular = (file) => {
    try {
      return statSync(file).isFile();
    } catch {
      return false;
    }
  };
  if (isAbsolute(target)) {
    if (isPlainDir(target)) return resolveCodeAgentCliInRoot(target);
    if (!isRegular(target)) return '';
    return skipIde && isIdeShell(target) ? '' : target;
  }
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'PATH';
  const dirs = String(env[pathKey] || '').split(delimiter).filter(Boolean);
  const exts = process.platform === 'win32'
    ? (/\.(exe|cmd|bat)$/i.test(target) ? [''] : ['.exe', '.cmd', '.bat'])
    : [''];
  for (const rawDir of dirs) {
    const dir = rawDir.replace(/^"|"$/g, '');
    for (const ext of exts) {
      const candidate = join(dir, target + ext);
      if (isRegular(candidate) && !(skipIde && isIdeShell(candidate))) return candidate;
    }
  }
  // CodeAgentCLI installs outside PATH on Windows: the all-users installer uses
  // %ProgramFiles%\CodeAgentCLI and the per-user installer uses
  // %LOCALAPPDATA%\Programs\CodeAgentCLI. A service keeps the PATH it was started
  // with, so a shim that was just installed (or installed per-user) is not found
  // by `where`; probe the documented install roots before giving up.
  if (process.platform === 'win32' && /^(?:codeagent|codeagentcli|cac)$/i.test(target)) {
    const programFiles = cleanString(env.ProgramFiles || env.PROGRAMFILES);
    const programFilesX86 = cleanString(env['ProgramFiles(x86)']);
    const localAppData = cleanString(env.LOCALAPPDATA);
    const installRoots = [
      programFiles && join(programFiles, 'CodeAgentCLI'),
      programFilesX86 && join(programFilesX86, 'CodeAgentCLI'),
      localAppData && join(localAppData, 'Programs', 'CodeAgentCLI'),
    ].filter(Boolean);
    for (const installRoot of installRoots) {
      for (const ext of exts) {
        const candidate = join(installRoot, target + ext);
        if (isRegular(candidate) && !(skipIde && isIdeShell(candidate))) return candidate;
      }
      const cli = resolveCodeAgentCliInRoot(installRoot);
      if (cli && !(skipIde && isIdeShell(cli))) return cli;
    }
  }
  return '';
}

export function resolveCodeAgentCommand(input = {}, env = process.env) {
  const explicit = cleanString(input.command);
  const baseArgs = Array.isArray(input.args) ? input.args.filter((a) => typeof a === 'string') : [];
  // A Windows npm shim is handed off as Node plus its verified script. Node alone
  // would treat the first conversation as program input.
  if (/^node(?:js)?(?:\.exe)?$/i.test(basename(explicit)) &&
      (!baseArgs[0] || !isAbsolute(baseArgs[0]) || !isPlainFile(baseArgs[0]))) {
    throw new Error('codeagent_cli_entry_missing');
  }
  if (explicit && !isIdeShell(explicit)) {
    if (isAbsolute(explicit) && isPlainDir(explicit)) {
      const cli = resolveCodeAgentCliInRoot(explicit);
      if (cli) return { command: cli, args: baseArgs };
    }
    return { command: explicit, args: baseArgs };
  }
  const found =
    resolveCommandFile(DEFAULT_COMMAND, env) ||
    resolveCommandFile(LEGACY_COMMAND, env) ||
    resolveCommandFile('codeagentcli', env);
  if (found) return { command: found, args: baseArgs };
  return { command: DEFAULT_COMMAND, args: baseArgs };
}

/** Add enterprise root CA cert when running codeagentcli.exe directly outside its .bat/.cmd wrapper. */
export function applyDirectCliEnv(env, command) {
  const file = cleanString(command).replace(/^"|"$/g, '');
  if (!file || !isAbsolute(file) || basename(file).toLowerCase() !== CLI_EXE) return env;
  const root = installRootOf(file);
  const cert = root ? join(root, 'custom', 'cert.pem') : '';
  const hasCert = Object.keys(env).some((k) => k.toUpperCase() === 'NODE_EXTRA_CA_CERTS' && cleanString(env[k]));
  if (cert && isPlainFile(cert) && !hasCert) {
    return { ...env, NODE_EXTRA_CA_CERTS: cert };
  }
  return env;
}

function quoteCmdArg(arg) {
  const text = String(arg);
  if (text === '') return '""';
  if (!/[\s"&|<>^()!%]/.test(text)) return text;
  return `"${text.replace(/"/g, '\\"')}"`;
}

/** Spawn codeagent handling Windows .cmd/.bat corporate wrappers via cmd.exe /d /s /c "call ...". */
export function spawnCodeAgent(command, args = [], options = {}) {
  const file = cleanString(command);
  if (/[\r\n\0]/.test(file)) throw new Error('CodeAgent command contains invalid control characters');
  const env = applyDirectCliEnv({ ...(options.env || process.env) }, file);
  const spawnOpts = { ...options, env, windowsHide: true };
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(file)) {
    const head = /^[A-Za-z0-9_.-]+$/.test(file) ? file : `"${normalize(file).replace(/"/g, '')}"`;
    const tail = args.map(quoteCmdArg).join(' ');
    const line = tail ? `call ${head} ${tail}` : `call ${head}`;
    return spawn('cmd.exe', ['/d', '/s', '/c', `"${line}"`], {
      ...spawnOpts,
      windowsVerbatimArguments: true,
    });
  }
  return spawn(file, args, { ...spawnOpts, shell: false });
}

export function modelOptions(...lists) {
  const models = [];
  const seen = new Set();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const value = cleanString(typeof item === 'string' ? item : item?.id || item?.value || item?.model || item?.modelId);
      if (!value || value === 'default' || seen.has(value.toLowerCase())) continue;
      seen.add(value.toLowerCase());
      const label = cleanString(item?.displayName || item?.label || item?.name || item?.modelName) || value;
      models.push({ value, label });
    }
  }
  return models;
}

/** Read local .cac settings, .credentials.json, and ~/.cac.json model cache without running processes. */
export function readLocalConfigSnapshot(configDir, hostHome, workspace) {
  const userSettings = readJsonSafe(join(configDir, 'settings.json'));
  const wsLocal = workspace ? readJsonSafe(join(workspace, '.cac', 'settings.local.json')) : null;
  const wsSettings = workspace ? readJsonSafe(join(workspace, '.cac', 'settings.json')) : null;
  const credentials = readJsonSafe(join(configDir, '.credentials.json'));
  const state = readJsonSafe(join(hostHome, STATE_FILE)) || readJsonSafe(join(configDir, STATE_FILE));

  const envFromSettings = userSettings?.env && typeof userSettings.env === 'object' ? userSettings.env : {};
  const configuredModel =
    cleanString(wsLocal?.model) ||
    cleanString(wsSettings?.model) ||
    cleanString(userSettings?.model) ||
    cleanString(envFromSettings.ANTHROPIC_MODEL) ||
    undefined;
  const configuredEffort =
    cleanString(wsLocal?.effortLevel) ||
    cleanString(userSettings?.effortLevel) ||
    cleanString(envFromSettings.CLAUDE_CODE_EFFORT_LEVEL) ||
    undefined;

  const hasAuthToken = Boolean(
    cleanString(envFromSettings.ANTHROPIC_AUTH_TOKEN) ||
    cleanString(envFromSettings.ANTHROPIC_API_KEY) ||
    cleanString(envFromSettings.CODEAGENT3_X_AUTH_TOKEN),
  );
  // An explicit API key / gateway token is non-interactive auth; a cached account or user ID
  // is not. Only this flag may override a confirmed interactive logout.
  const hasApiKey = Boolean(
    hasAuthToken ||
    cleanString(credentials?.apiKey) ||
    cleanString(credentials?.api_key),
  );
  const hasCredsFile = Boolean(
    credentials &&
    typeof credentials === 'object' &&
    Object.keys(credentials).length > 0,
  );
  const customGateway = Boolean(cleanString(envFromSettings.ANTHROPIC_BASE_URL));

  const cachedModels = modelOptions(
    [configuredModel],
    state?.enterpriseModelOptionsCacheV3_5,
    state?.enterpriseModelOptionsCache,
    state?.customModels,
    userSettings?.customModels,
  );

  return {
    configuredModel,
    configuredEffort,
    hasApiKey,
    hasCredentials: hasApiKey || hasCredsFile,
    customGateway,
    cachedModels,
  };
}

function stripMcpServers(state) {
  const out = state && typeof state === 'object' && !Array.isArray(state) ? { ...state } : {};
  delete out.mcpServers;
  if (out.projects && typeof out.projects === 'object' && !Array.isArray(out.projects)) {
    out.projects = Object.fromEntries(
      Object.entries(out.projects).map(([dir, proj]) => {
        if (!proj || typeof proj !== 'object' || Array.isArray(proj)) return [dir, proj];
        const { mcpServers: _dropped, ...rest } = proj;
        return [dir, rest];
      }),
    );
  }
  return out;
}

/**
 * Create an isolated HOME/USERPROFILE directory containing a cloned .cac.json with
 * only the admitted mcpServers (empty {} for probes/read-only, Clowder MCP for normal turns).
 */
export function prepareShadowHome({ hostHome, configDir, runHome, mcpServers = {} }) {
  const shadowDir = join(runHome, 'shadow-home');
  mkdirSync(shadowDir, { recursive: true, mode: 0o700 });
  const realState =
    readJsonSafe(join(hostHome, STATE_FILE)) ||
    (configDir ? readJsonSafe(join(configDir, STATE_FILE)) : null) ||
    {};
  const nextState = {
    ...stripMcpServers(realState),
    mcpServers: mcpServers && typeof mcpServers === 'object' && !Array.isArray(mcpServers) ? mcpServers : {},
  };
  writeFileSync(join(shadowDir, STATE_FILE), JSON.stringify(nextState, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  });
  return shadowDir;
}
