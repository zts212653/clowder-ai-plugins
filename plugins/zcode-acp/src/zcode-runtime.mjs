// Locating, configuring and starting the ZCode CLI app-server.
import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { NdjsonPeer, RPC, RpcError } from './rpc.mjs';

export const DEFAULT_ZCODE_CLI = '/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs';
export const DEFAULT_PROVIDER_TEMPLATE = 'zai-api';
export const PROVIDER_ID = 'zcode-acp';
const API_TYPES = ['anthropic-messages', 'openai-chat-completions', 'openai-responses'];

export class BridgeConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BridgeConfigError';
  }
}

const realHome = () => userInfo().homedir;

/** Deepest existing ancestor of a path (canonical spelling) and the missing segments below it. */
function locate(path) {
  let existing = resolve(path);
  const tail = [];
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) break;
    tail.unshift(basename(existing));
    existing = parent;
  }
  return { real: realpathSync.native(existing), tail };
}

/** Directory identity: the same for every spelling, case variant, symlink or firmlink. */
function identity(path) {
  try {
    const stats = statSync(path);
    return `${stats.dev}:${stats.ino}`;
  } catch {
    return undefined;
  }
}

const MAX_LINK_HOPS = 40;

/**
 * Where a write to `path` would land, resolved the way the OS resolves it. Existing paths are
 * answered by the OS itself: a relative link counts from where it really sits, which string
 * arithmetic gets wrong once a directory was reached through another link. Missing paths are
 * resolved one component at a time from their real parent, following dangling links. A chain
 * that cannot be decided is an error, not a guess.
 */
function landing(path, hops = { count: 0 }) {
  try {
    return realpathSync.native(path);
  } catch {
    // missing, or a dangling link on the way: resolve below
  }
  const parentPath = dirname(path);
  if (parentPath === path) return path;
  const parent = landing(parentPath, hops);
  const name = basename(path);
  if (name === '' || name === '.') return parent;
  if (name === '..') return dirname(parent);
  const leaf = join(parent, name);
  let stats;
  try {
    stats = lstatSync(leaf);
  } catch {
    return leaf; // nothing there yet: a write creates it here
  }
  if (!stats.isSymbolicLink()) return leaf;
  hops.count += 1;
  if (hops.count > MAX_LINK_HOPS) {
    throw new BridgeConfigError(`Cannot tell where ${path} leads: too many symbolic links`);
  }
  const text = readlinkSync(leaf);
  // Unnormalized on purpose: in "a/../b" the link "a" must be followed before going up.
  return landing(isAbsolute(text) ? text : `${parent}/${text}`, hops);
}

const isDirectory = (path) => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

/** Identities of the real directories from where `path` lands up to the file system root. */
function ancestorIds(path) {
  const ids = [];
  for (let current = locate(landing(path)).real; ; current = dirname(current)) {
    const id = identity(current);
    if (id) ids.push(id);
    if (dirname(current) === current) return ids;
  }
}

/** Without a desktop ~/.zcode yet: would a write to `path` create it? */
function createsDesktopData(path, home) {
  const { real, tail } = locate(landing(path));
  return identity(real) === identity(home) && tail[0]?.toLowerCase() === '.zcode';
}

/**
 * Everything reachable from `root` with symlinks followed (cycles skipped): the real
 * directories reached, every symlink met on the way, and each file handed to
 * `onFile(path, viaLink)`.
 */
function walkTree(root, { limit, onFile, skip = new Set() }) {
  const directories = [];
  const links = [];
  const ids = new Set();
  const pending = [root];
  let entries = 0;
  while (pending.length > 0) {
    const dir = pending.pop();
    const id = identity(dir);
    if (!id || ids.has(id)) continue;
    ids.add(id);
    directories.push({ path: dir, id });
    let list;
    try {
      list = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries += list.length;
    if (entries > limit) return { directories, links, ids, truncated: true };
    for (const entry of list) {
      const path = join(dir, entry.name);
      if (skip.has(path)) continue;
      if (entry.isDirectory()) {
        pending.push(path);
      } else if (entry.isSymbolicLink()) {
        links.push(path);
        if (isDirectory(path)) pending.push(path);
        else onFile?.(path, true);
      } else if (entry.isFile()) {
        onFile?.(path, false);
      }
    }
  }
  return { directories, links, ids, truncated: false };
}

/**
 * User content a ZCode home only reads. Clowder's library links the same skill (and may link the
 * same instructions) into both homes on purpose, so sharing it is not sharing session storage.
 */
const sharedContent = (home) => new Set([join(home, '.zcode', 'skills'), join(home, '.zcode', 'AGENTS.md')]);

/** Upper bound for either walk; the measured desktop data had ~58k entries. */
const SCAN_LIMIT = 1_000_000;

/**
 * The storage the bridge's ZCode writes to (the whole data dir, links followed) and the
 * storage the desktop ZCode uses (everything reachable from home/.zcode, links followed)
 * must not overlap, whichever side moved its data where: no directory reached from both,
 * no bridge write location or link landing inside a desktop directory (nor the reverse), no
 * file reached from both (through hard or symbolic links), and no not-yet-created file both
 * sides link to. Returns the first shared path and how.
 */
function sharedWithDesktop(dir, home) {
  const desktopRoot = join(home, '.zcode');
  const writeRoots = [dir, join(dir, '.zcode'), join(dir, 'zcode-acp')];
  // Files: a file both sides reach is shared however each side reaches it. Plainly on both
  // sides means a hard link (nlink > 1); otherwise at least one side goes through a symlink.
  const bridgeFiles = new Map(); // identity -> path, every file the bridge reaches
  const bridgeSpecial = new Set(); // identities with several names or reached through a link
  const bridge = walkTree(dir, {
    skip: sharedContent(dir),
    limit: SCAN_LIMIT,
    onFile: (path, viaLink) => {
      try {
        const stats = statSync(path);
        const id = `${stats.dev}:${stats.ino}`;
        bridgeFiles.set(id, path);
        if (viaLink || stats.nlink > 1) bridgeSpecial.add(id);
      } catch {
        // vanished or dangling while walking
      }
    },
  });
  if (bridge.truncated) {
    throw new BridgeConfigError(`--data-dir ${dir} reaches more than ${SCAN_LIMIT} entries; use a dedicated directory`);
  }
  if (!identity(desktopRoot)) {
    const path = [...writeRoots, ...bridge.links].find((candidate) => createsDesktopData(candidate, home));
    return path ? { path, via: 'would create the desktop data' } : undefined;
  }
  const desktopLinked = new Set(); // files the desktop reaches through a link (always cheap)
  const desktopAll = new Set(); // every desktop file, only when the bridge has special files
  const wantAll = bridgeSpecial.size > 0;
  const desktop = walkTree(desktopRoot, {
    skip: sharedContent(home),
    limit: SCAN_LIMIT,
    onFile: (path, viaLink) => {
      if (!viaLink && !wantAll) return;
      const id = identity(path);
      if (!id) return;
      if (viaLink) desktopLinked.add(id);
      if (wantAll) desktopAll.add(id);
    },
  });
  if (desktop.truncated) {
    throw new BridgeConfigError(
      `Cannot verify that --data-dir ${dir} is separate from the desktop ZCode data: ${desktopRoot} reaches more than ${SCAN_LIMIT} entries`,
    );
  }
  const inDesktop = (path) => ancestorIds(path).some((id) => desktop.ids.has(id));
  const root = writeRoots.find(inDesktop);
  if (root) return { path: root, via: 'lies in the desktop data' };
  const directory = bridge.directories.find(({ id }) => desktop.ids.has(id));
  if (directory) return { path: directory.path, via: 'directory also used by the desktop' };
  const link = bridge.links.find(inDesktop);
  if (link) return { path: link, via: 'symbolic link into the desktop data' };
  for (const [id, path] of bridgeFiles) {
    if (desktopLinked.has(id) || (bridgeSpecial.has(id) && desktopAll.has(id))) {
      return { path, via: 'file also used by the desktop' };
    }
  }
  // Links may point at files or directories that do not exist yet; the first write creates
  // them. A desktop link may not land inside the bridge storage (existing or not), and links
  // on both sides may not share a future landing.
  const desktopIntoBridge = desktop.links.find((path) => ancestorIds(path).some((id) => bridge.ids.has(id)));
  if (desktopIntoBridge) return { path: desktopIntoBridge, via: 'desktop link into the bridge data' };
  const desktopFutures = new Set(desktop.links.map(futureKey).filter(Boolean));
  const sharedFuture = bridge.links.find((path) => desktopFutures.has(futureKey(path)));
  if (sharedFuture) return { path: sharedFuture, via: 'link to a not yet created file the desktop links to as well' };
  return undefined;
}

/** For a link whose target does not exist yet: where the first write creates it. */
function futureKey(path) {
  const { real, tail } = locate(landing(path));
  return tail.length > 0 ? `${identity(real)}/${tail.join('/').toLowerCase()}` : undefined;
}

// ─── Locating ZCode ───────────────────────────────────────────────────────────

export function locateZcode({ zcodeCli, builtinProviderConfig } = {}) {
  const cli = resolve(zcodeCli ?? DEFAULT_ZCODE_CLI);
  if (!existsSync(cli)) {
    throw new BridgeConfigError(`ZCode CLI not found at ${cli}. Install ZCode.app or pass --zcode-cli <path to zcode.cjs>.`);
  }
  const realCli = realpathSync(cli);
  const builtin = resolve(builtinProviderConfig ?? join(dirname(realCli), '..', 'config', 'provider', 'zcode-builtin.json'));
  if (!existsSync(builtin)) {
    throw new BridgeConfigError(
      `ZCode built-in provider config not found at ${builtin}. Pass --builtin-provider-config <path to zcode-builtin.json>.`,
    );
  }
  return { zcodeCli: realCli, builtinProviderConfig: builtin, appVersion: readAppVersion(realCli) };
}

/** .../ZCode.app/Contents/Resources/glm/zcode.cjs -> CFBundleShortVersionString of .../Contents/Info.plist */
function readAppVersion(cli) {
  try {
    const plist = readFileSync(join(dirname(cli), '..', '..', 'Info.plist'), 'utf8');
    return /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)?.[1];
  } catch {
    return undefined;
  }
}

/** zcode.cjs opens its databases with node:sqlite; fail with a readable message when it is missing. */
export async function assertNodeCanRunZcode(nodePath) {
  if (nodePath !== process.execPath) return; // an explicit --zcode-node is the operator's call
  try {
    await import('node:sqlite');
  } catch {
    throw new BridgeConfigError(
      `Node ${process.versions.node} has no node:sqlite, which the ZCode CLI needs. Run zcode-acp with Node 24, or pass --zcode-node <node binary>.`,
    );
  }
}

// ─── Data directory and environment ───────────────────────────────────────────

export function defaultDataDir() {
  return join(realHome(), '.zcode-acp');
}

/**
 * ZCode keeps its session database, logs and plugins under os.homedir()/.zcode/cli and
 * only part of its state under ZCODE_DATA_BASE_DIR, so both point at the bridge's own
 * directory. Sharing the desktop app's ~/.zcode would put every cat session into the
 * desktop history and let "always allow" rules cross between them. Checked before anything
 * is created, by where both sides really store data (see sharedWithDesktop).
 */
export function prepareDataDir(dataDir, { home = realHome() } = {}) {
  const dir = resolve(dataDir ?? defaultDataDir());
  const shared = sharedWithDesktop(dir, home);
  if (shared) {
    throw new BridgeConfigError(
      `--data-dir ${dir} would share storage with the desktop ZCode data in ${join(home, '.zcode')}: ${shared.path} (${shared.via}); choose a separate directory.`,
    );
  }
  mkdirSync(join(dir, 'zcode-acp'), { recursive: true, mode: 0o700 });
  return dir;
}

/**
 * ZCode watches its personal provider config and re-reads it on change, so bridges that
 * share a data dir must not share that file: each process writes its own.
 */
export function providerConfigPath(dataDir, pid = process.pid) {
  return join(dataDir, 'zcode-acp', 'run', `provider-${pid}.json`);
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/**
 * Remove provider configs (they hold the key) left behind by bridges that are gone.
 * 0.1.0's shared zcode-acp/provider_config.json carries no owner, so a running old bridge
 * may still depend on it: it is left for the operator to delete.
 */
export function sweepStaleProviderConfigs(dataDir, alive = processAlive) {
  const dir = join(dataDir, 'zcode-acp', 'run');
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const removed = [];
  for (const name of names) {
    const match = /^provider-(\d+)\.json$/.exec(name);
    if (!match || alive(Number(match[1]))) continue;
    const path = join(dir, name);
    rmSync(path, { force: true });
    removed.push(path);
  }
  return removed;
}

export function buildZcodeEnv({ baseEnv = process.env, dataDir, builtinProviderConfig, personalProviderConfig, home = realHome() }) {
  const env = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    // Drops ZCODE_ACP_* (including the API key) and any inherited ZCode overrides.
    if (!key.startsWith('ZCODE_') && value !== undefined) env[key] = value;
  }
  env.HOME = dataDir;
  env.ZCODE_DATA_BASE_DIR = dataDir;
  env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = builtinProviderConfig;
  env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = personalProviderConfig;
  // Tools started by ZCode inherit HOME=dataDir. Point git and gh back at the user's own
  // configuration so a cat can still commit and use gh. ssh reads the passwd home anyway.
  const gitConfig = join(home, '.gitconfig');
  if (!env.GIT_CONFIG_GLOBAL && existsSync(gitConfig)) env.GIT_CONFIG_GLOBAL = gitConfig;
  const ghConfig = join(home, '.config', 'gh');
  if (!env.GH_CONFIG_DIR && existsSync(ghConfig)) env.GH_CONFIG_DIR = ghConfig;
  return env;
}

// ─── Personal provider config ─────────────────────────────────────────────────

export function readApiKey({ env = process.env, apiKeyFile, dataDir }) {
  if (typeof env.ZCODE_ACP_API_KEY === 'string' && env.ZCODE_ACP_API_KEY.trim()) {
    return { apiKey: env.ZCODE_ACP_API_KEY.trim(), source: 'ZCODE_ACP_API_KEY' };
  }
  const file = resolve(apiKeyFile ?? join(dataDir, 'api-key'));
  if (!existsSync(file)) return { apiKey: undefined, source: file };
  const apiKey = readFileSync(file, 'utf8').trim();
  return { apiKey: apiKey || undefined, source: file };
}

/**
 * A personal provider. With a template (any templateId in zcode-builtin.json, e.g.
 * zai-api for the Z.ai Coding Plan) ZCode fills in the endpoint and models; overrides
 * replace them. The key has to live in the rule itself: ZCode drops API-key providers
 * without one, and never asks the client for it (interaction/requestProviderRuntimeHeaders
 * only serves account providers).
 */
export function buildProviderRule({ builtinConfig, id = PROVIDER_ID, name, template, baseUrl, apiType, models, apiKey }) {
  const templates = builtinConfig?.config?.providerConfigRules?.templateRules ?? [];
  const chosen = template ? templates.find((rule) => rule.templateId === template) : undefined;
  if (template && !chosen) {
    const known = templates.map((rule) => rule.templateId).join(', ');
    throw new BridgeConfigError(`Unknown --provider-template ${template}. Known templates: ${known}`);
  }
  if (apiType && !API_TYPES.includes(apiType)) {
    throw new BridgeConfigError(`--api-type must be one of ${API_TYPES.join(', ')}`);
  }
  if (!chosen && (!baseUrl || !models?.length)) {
    throw new BridgeConfigError('Without --provider-template, pass --base-url and --models.');
  }
  const accessType = chosen?.config?.access?.type ?? 'api-key';
  const api =
    baseUrl || apiType || !chosen
      ? { type: apiType ?? chosen?.config?.api?.type ?? 'anthropic-messages', baseUrl: baseUrl ?? chosen.config.api.baseUrl }
      : undefined;
  return {
    providerId: id,
    ...(chosen ? { templateId: chosen.templateId } : {}),
    providerName: name ?? chosen?.templateNameMap?.['en-US'] ?? 'zcode-acp',
    enabled: true,
    config: {
      group: 'standard-personal',
      access: { type: accessType, apiKey },
      ...(api ? { api } : {}),
      ...(models?.length ? { personalModelIds: models } : {}),
    },
  };
}

/** Providers from one --provider-file; a missing file means "none". Errors never quote the content (it holds keys). */
export function readProviderFile(path, { required = false } = {}) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT' && !required) return [];
    throw new BridgeConfigError(`Cannot read provider file ${path} (${error.code})`);
  }
  let providers;
  try {
    providers = JSON.parse(text).providers;
  } catch {
    throw new BridgeConfigError(`Provider file ${path} is not valid JSON`);
  }
  if (!Array.isArray(providers) || providers.some((provider) => typeof provider?.apiKey !== 'string' || !provider.apiKey)) {
    throw new BridgeConfigError(`Provider file ${path} needs "providers": [{ ..., "apiKey" }]`);
  }
  return providers;
}

/**
 * Every provider this process offers, the default one first. ZCODE_ACP_PROVIDER_FILE (a member
 * bound to its own account or key) replaces all other sources, so no other key can be used.
 */
export function collectProviderRules({ env = process.env, options = {}, dataDir, builtinConfig }) {
  const bound = env.ZCODE_ACP_PROVIDER_FILE?.trim();
  const listed = bound
    ? readProviderFile(resolve(bound), { required: true })
    : (options.providerFiles ?? []).flatMap((path) => readProviderFile(resolve(path)));
  const rules = listed.map((provider) => buildProviderRule({ builtinConfig, ...provider }));
  if (bound || rules.some((rule) => rule.providerId === PROVIDER_ID)) return { rules, bound: Boolean(bound) };
  const { apiKey, source } = readApiKey({ env, apiKeyFile: options.apiKeyFile, dataDir });
  if (!apiKey) return { rules, missingKeySource: source };
  const own = buildProviderRule({
    builtinConfig,
    template: options.baseUrl && !options.providerTemplate ? undefined : (options.providerTemplate ?? DEFAULT_PROVIDER_TEMPLATE),
    baseUrl: options.baseUrl,
    apiType: options.apiType,
    models: options.models,
    apiKey,
  });
  return { rules: [own, ...rules] };
}

export function personalProviderConfig(rules) {
  return {
    schemaVersion: 1, // the file schema is strict: only schemaVersion and config
    config: {
      providerConfigRules: { providerRules: rules },
      modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
    },
  };
}

/** Atomic, owner-only write; concurrent bridges sharing a data dir write identical content. */
export function writePrivateJson(path, value) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, path);
}

// ─── Process ──────────────────────────────────────────────────────────────────

/**
 * Start `zcode.cjs app-server` and wait until its storage is ready.
 * @returns {Promise<{ peer: NdjsonPeer, child: import('node:child_process').ChildProcess, capabilities: object, stderrTail: () => string }>}
 */
export async function startAppServer({ nodePath, zcodeCli, cwd, env, onRequest, onNotification, log, startupTimeoutMs = 120_000 }) {
  const child = spawn(nodePath, [zcodeCli, 'app-server', '--cwd', cwd], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk).slice(-4000);
    for (const line of chunk.split('\n')) if (line.trim()) log(`[zcode] ${line}`);
  });
  let readyResolve;
  const ready = new Promise((resolveReady) => {
    readyResolve = resolveReady;
  });
  const peer = new NdjsonPeer({
    readable: child.stdout,
    writable: child.stdin,
    dialect: 'zcode',
    label: 'zcode app-server',
    log,
    onRequest,
    onNotification: (method, params) => {
      if (method === 'startup/storageState' && params?.phase === 'ready') readyResolve();
      onNotification(method, params);
    },
  });
  const exited = new Promise((resolveExit) => {
    child.on('exit', (code, signal) => {
      peer.close(`app-server exited (code ${code}, signal ${signal})`);
      resolveExit({ code, signal });
    });
    child.on('error', (error) => {
      peer.close(`app-server failed to start: ${error.message}`);
      resolveExit({ code: null, signal: null, error });
    });
  });
  let timer;
  const timeout = new Promise((resolveTimeout) => {
    timer = setTimeout(() => resolveTimeout('timeout'), startupTimeoutMs);
    timer.unref?.();
  });
  const outcome = await Promise.race([ready.then(() => 'ready'), exited.then(() => 'exited'), timeout]);
  clearTimeout(timer);
  if (outcome !== 'ready') {
    child.kill('SIGKILL');
    const detail = stderr.trim() ? `: ${stderr.trim().split('\n').slice(-3).join(' | ')}` : '';
    throw new RpcError(RPC.INTERNAL, `ZCode app-server did not become ready (${outcome})${detail}`);
  }
  let capabilities;
  try {
    capabilities = await peer.request('runtime/capabilities', {}, { timeoutMs: 30_000 });
  } catch (error) {
    child.kill('SIGKILL');
    throw new RpcError(RPC.INTERNAL, `ZCode app-server rejected runtime/capabilities (${error.message}); the ZCode Protocol may have changed`);
  }
  return { peer, child, capabilities, exited, stderrTail: () => stderr };
}

/** Close stdin (ZCode exits on its own within ~200ms), then escalate. */
export async function stopAppServer(server, { graceMs = 3000 } = {}) {
  if (!server || server.child.exitCode !== null || server.child.signalCode !== null) return;
  server.child.stdin.end();
  const done = (ms) => Promise.race([server.exited, new Promise((resolveWait) => setTimeout(resolveWait, ms))]);
  await done(graceMs);
  if (server.child.exitCode === null && server.child.signalCode === null) {
    server.child.kill('SIGTERM');
    await done(2000);
  }
  if (server.child.exitCode === null && server.child.signalCode === null) server.child.kill('SIGKILL');
}
