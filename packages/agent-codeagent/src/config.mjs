import { execFileSync, spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, extname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';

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

/**
 * A `.bat`/`.cmd` install root almost always ships the real executable one
 * level deeper (`versions/<ver>/bin/codeagentcli.exe` or `bin/
 * codeagentcli.exe`). Launching that file directly skips the whole
 * `cmd.exe /d /s /c call` cold-start and antivirus scan chain, and
 * applyDirectCliEnv() then mounts the enterprise root CA for it.
 */
function preferDirectCliExe(candidate, platform) {
  if (platform !== 'win32' || !/\.(?:cmd|bat)$/i.test(candidate)) return candidate;
  const direct = resolveCodeAgentCliInRoot(dirname(candidate));
  if (direct && !isIdeShell(direct)) return direct;
  return candidate;
}

const REGISTRY_PATH_TTL_MS = 60_000;
const REGISTRY_PATH_ENV = 'CODEAGENT_DISABLE_REGISTRY_PATH';
const REGISTRY_PATH_KEYS = [
  'HKCU\\Environment',
  'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
];
const registryPathCache = { at: 0, value: [] };

/** Expand %VAR% references from the given environment only; never through a shell. */
function expandEnvironmentReferences(text, env, depth = 0) {
  const value = String(text ?? '');
  if (depth > 4) return value;
  const names = Object.keys(env || {});
  const next = value.replace(/%([A-Za-z_][A-Za-z0-9_()]*)%/g, (match, name) => {
    const key = names.find((candidate) => candidate.toUpperCase() === name.toUpperCase());
    return key ? String(env[key]) : match;
  });
  return next === value ? value : expandEnvironmentReferences(next, env, depth + 1);
}

/** Extract the `Path` value from one `reg.exe query` receipt. */
export function parseWindowsRegistryPathQuery(output) {
  for (const line of String(output ?? '').split(/\r?\n/)) {
    const match = /^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/i.exec(line);
    if (match) return match[1];
  }
  return '';
}

function queryRegistryPathValue(key, env) {
  try {
    const output = execFileSync('reg.exe', ['query', key, '/v', 'Path'], {
      encoding: 'utf8',
      timeout: 2000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return parseWindowsRegistryPathQuery(output);
  } catch {
    return '';
  }
}

/**
 * Read the Windows PATH out of the registry when the process PATH lookup
 * missed. A service keeps the PATH it was started with, so a client installed
 * afterwards (or onto a non-default drive such as D:\ProgramFiles\
 * CodeAgentCLI) is invisible until the app restarts. Read-only reg.exe, no
 * shell interpolation, and a short in-memory cache (empty results included) so
 * repeated detect polls never spawn it twice.
 */
export function readWindowsRegistryPath(
  env = process.env,
  { now = Date.now(), readValue = queryRegistryPathValue } = {},
) {
  // Escape hatch for deterministic tests and operators who must not read the
  // machine PATH (a stale registry PATH could otherwise resolve an unrelated
  // install during fixtures).
  if (/^(?:1|true)$/i.test(cleanString(env?.[REGISTRY_PATH_ENV]))) return [];
  if (now - registryPathCache.at < REGISTRY_PATH_TTL_MS) return registryPathCache.value;
  const dirs = [];
  for (const key of REGISTRY_PATH_KEYS) {
    // %VAR% references are expanded from the supplied environment only; the
    // value never passes through cmd.exe or a shell.
    const value = expandEnvironmentReferences(String(readValue(key, env) || ''), env);
    for (const entry of value.split(';')) {
      const dir = entry.trim().replace(/^"|"$/g, '');
      if (dir) dirs.push(dir);
    }
  }
  registryPathCache.at = now;
  registryPathCache.value = [...new Set(dirs)];
  return registryPathCache.value;
}

function registryDirectories(reader, env) {
  let raw;
  try {
    raw = reader(env);
  } catch {
    return [];
  }
  const list = Array.isArray(raw) ? raw : String(raw ?? '').split(';');
  return list.map((entry) => cleanString(entry).replace(/^"|"$/g, '')).filter(Boolean);
}

/** A real executable with content on disk, never an IDE wrapper shell. */
export function isUsableCliBinary(file) {
  const value = cleanString(file).replace(/^"|"$/g, '');
  if (!value || !isAbsolute(value) || isIdeShell(value)) return false;
  try {
    const stat = statSync(value);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

/**
 * Version from install metadata only: `current.json`, the `versions/<ver>`
 * path segment, `bin/app/manifest.json`, or a neighboring `package.json` (the
 * npm shim case, where the client script sits next to its package). Pure file
 * reads, so detection never needs a `--version` process.
 */
export function readInstalledVersion(command, baseArgs = []) {
  const file = cleanString(command).replace(/^"|"$/g, '');
  if (!file || !isAbsolute(file)) return { version: '', source: '' };
  // A packaged Node interpreter may have its own version tree and package.json.
  // Only the client script is evidence about the CLI in this launch shape.
  if (/^node(?:\.exe)?$/i.test(basename(file))) {
    const script = baseArgs.find((arg) => typeof arg === 'string' && isAbsolute(arg));
    const version = script && cleanString(readJsonSafe(join(dirname(script), 'package.json'))?.version);
    return version ? { version, source: 'package_json' } : { version: '', source: '' };
  }
  const root = installRootOf(file);
  if (root) {
    const current = readJsonSafe(join(root, 'current.json'));
    const version = cleanString(current?.version || current?.current);
    if (version) return { version, source: 'current_json' };
  }
  const versioned = /[\\/]versions[\\/]([^\\/]+)[\\/]/i.exec(file);
  if (versioned && VERSION_DIR.test(versioned[1])) return { version: versioned[1], source: 'versions_dir' };
  for (const base of [dirname(file), dirname(dirname(file))]) {
    for (const candidate of [join(base, 'app', 'manifest.json'), join(base, 'manifest.json')]) {
      const version = cleanString(readJsonSafe(candidate)?.version);
      if (version) return { version, source: 'manifest' };
    }
  }
  const packageDirs = [];
  for (const arg of baseArgs) {
    if (typeof arg === 'string' && isAbsolute(arg)) packageDirs.push(dirname(arg));
  }
  packageDirs.push(dirname(file), dirname(dirname(file)));
  for (const dir of new Set(packageDirs)) {
    const version = cleanString(readJsonSafe(join(dir, 'package.json'))?.version);
    if (version) return { version, source: 'package_json' };
  }
  return { version: '', source: '' };
}

export function resolveCommandFile(
  command,
  env = process.env,
  { skipIde = true, platform = process.platform, readRegistryPath = readWindowsRegistryPath } = {},
) {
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
    // A Windows executable always carries an extension when launched
    // programmatically (CreateProcess appends .exe); a bare extensionless file
    // such as D:\ProgramFiles\CodeAgentCLI\codeagent is an installer artifact.
    if (platform === 'win32' && !extname(target)) return '';
    if (skipIde && isIdeShell(target)) return '';
    return preferDirectCliExe(target, platform);
  }
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'PATH';
  const pathDirs = String(env[pathKey] || '')
    .split(delimiter)
    .filter(Boolean)
    .map((dir) => dir.replace(/^"|"$/g, ''));
  const exts = platform === 'win32' ? (/\.(exe|cmd|bat)$/i.test(target) ? [''] : ['.exe', '.cmd', '.bat']) : [''];
  // Windows-native precedence (where.exe semantics): PATH directories are
  // visited in order, and within one directory .exe > .cmd > .bat. A newer
  // CodeAgentCLI\codeagent.bat earlier in PATH therefore wins over an older
  // codeagent.exe later in PATH, and is then upgraded to its direct
  // codeagentcli.exe by preferDirectCliExe().
  const searchDirectories = (directories) => {
    for (const dir of directories) {
      for (const ext of exts) {
        const candidate = join(dir, target + ext);
        if (!isRegular(candidate) || (skipIde && isIdeShell(candidate))) continue;
        return preferDirectCliExe(candidate, platform);
      }
    }
    return '';
  };
  const fromPath = searchDirectories(pathDirs);
  if (fromPath) return fromPath;
  // The registry fallback exists to find CodeAgentCLI after its installer wrote
  // PATH while this process kept the old one; it never widens arbitrary tool
  // discovery and only runs once the process PATH missed.
  if (platform === 'win32' && /^(?:codeagent|codeagentcli|cac)$/i.test(target)) {
    const known = new Set(pathDirs.map((dir) => dir.toLowerCase()));
    const extra = registryDirectories(readRegistryPath, env).filter((dir) => {
      if (known.has(dir.toLowerCase())) return false;
      known.add(dir.toLowerCase());
      return true;
    });
    const fromRegistry = searchDirectories(extra);
    if (fromRegistry) return fromRegistry;
  }
  // CodeAgentCLI installs outside PATH on Windows: the all-users installer uses
  // %ProgramFiles%\CodeAgentCLI and the per-user installer uses
  // %LOCALAPPDATA%\Programs\CodeAgentCLI. A service keeps the PATH it was started
  // with, so a shim that was just installed (or installed per-user) is not found
  // by `where`; probe the documented install roots before giving up.
  if (platform === 'win32' && /^(?:codeagent|codeagentcli|cac)$/i.test(target)) {
    const programFiles = cleanString(env.ProgramFiles || env.PROGRAMFILES);
    const programFilesX86 = cleanString(env['ProgramFiles(x86)']);
    const localAppData = cleanString(env.LOCALAPPDATA);
    const installRoots = [
      programFiles && join(programFiles, 'CodeAgentCLI'),
      programFilesX86 && join(programFilesX86, 'CodeAgentCLI'),
      localAppData && join(localAppData, 'Programs', 'CodeAgentCLI'),
    ].filter(Boolean);
    for (const installRoot of installRoots) {
      let shim = '';
      for (const ext of exts) {
        const candidate = join(installRoot, target + ext);
        if (isRegular(candidate) && !(skipIde && isIdeShell(candidate))) {
          shim = candidate;
          break;
        }
      }
      if (shim) {
        const direct = preferDirectCliExe(shim, platform);
        if (!(skipIde && isIdeShell(direct))) return direct;
      }
      const cli = resolveCodeAgentCliInRoot(installRoot);
      if (cli && !(skipIde && isIdeShell(cli))) return cli;
    }
  }
  return '';
}

export function resolveCodeAgentCommand(input = {}, env = process.env, options = {}) {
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
    resolveCommandFile(DEFAULT_COMMAND, env, options) ||
    resolveCommandFile(LEGACY_COMMAND, env, options) ||
    resolveCommandFile('codeagentcli', env, options);
  if (found) return { command: found, args: baseArgs };
  return { command: DEFAULT_COMMAND, args: baseArgs };
}

// The isolated helper does not inherit installer variables. Reconstruct only the
// selected Windows installation, including when an absolute launcher was supplied.
function applyVersionedInstall(env, file) {
  if (!/^(?:codeagent(?:-launcher|cli)?|cac)\.(?:exe|cmd|bat)$/i.test(basename(file))) return;
  const direct = basename(file).toLowerCase() === CLI_EXE;
  const root = direct ? installRootOf(file) : installRootOf(dirname(file));
  if (!root || !isPlainDir(join(root, 'versions')) || !isPlainDir(root)) return;
  const cli = direct ? file : resolveCodeAgentCliInRoot(root);
  // A launcher can resolve its own current version even when the direct
  // executable cannot be admitted (for example during an in-place update).
  if (!cli && isPlainFile(join(root, 'bin', 'codeagent-launcher.exe'))) {
    env.CLI_INSTALL_DIR = root;
    return;
  }
  if (!cli || !isPlainFile(cli) || isIdeShell(cli)) return;
  const bin = dirname(cli);
  const version = dirname(bin);
  if (basename(bin).toLowerCase() !== 'bin' || !VERSION_DIR.test(basename(version)) ||
      dirname(version).toLowerCase() !== join(root, 'versions').toLowerCase() ||
      !isPlainDir(version) || !isPlainDir(bin)) return;
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'CLI_INSTALL_DIR') delete env[key];
  }
  env.CLI_INSTALL_DIR = root;
  const key = Object.keys(env).find((name) => name.toLowerCase() === 'path') || 'PATH';
  const path = env[key] || '';
  if (path.split(delimiter)[0].toLowerCase() !== bin.toLowerCase()) {
    env[key] = path ? bin + delimiter + path : bin;
  }
}

/** Supply the selected installation and the direct executable's optional CA bundle. */
export function applyDirectCliEnv(env, command) {
  const file = cleanString(command).replace(/^"|"$/g, '');
  if (!file || !isAbsolute(file)) return env;
  if (process.platform === 'win32') applyVersionedInstall(env, file);
  if (basename(file).toLowerCase() !== CLI_EXE) return env;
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
