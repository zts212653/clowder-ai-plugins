import { execFile } from 'node:child_process';
import { stripVTControlCharacters } from 'node:util';
import {
  capabilityCacheDir,
  fingerprintBinary,
  readCapabilityCache,
  writeCapabilityCache,
} from './capability-cache.mjs';
import { modelOptions, spawnCodeAgent } from './config.mjs';

/**
 * Known CodeAgent CLI option arities & aliases (ported from ai-hub-huawei core/codeagent-capabilities.js)
 * so older releases such as 1.2605 drop unrecognized flags instead of exiting with unknown-option errors.
 */
export const ARITY = Object.freeze({
  '--disable-update': 0,
  '--skip-safe-check': 0,
  '--strict-mcp-config': 0,
  '--fork-session': 0,
  '--no-chrome': 0,
  '--disable-slash-commands': 0,
  '--continue': 0,
  '--print': 0,
  '--verbose': 0,
  '--include-partial-messages': 0,
  '--bare': 0,
  '--no-session-persistence': 0,
  '--setting-sources': 1,
  '--settings': 1,
  '--model': 1,
  '--effort': 1,
  '--permission-mode': 1,
  '--append-system-prompt-file': 1,
  '--system-prompt-file': 1,
  '--disabled-mcp-servers': 1,
  '--add-dir': 1,
  '--session-id': 1,
  '--tools': 1,
  '--output-format': 1,
  '--input-format': 1,
  '--mcp-config': 'many',
});

export const ALIASES = Object.freeze({
  '--append-system-prompt-file': ['--append-system-prompt'],
  '--system-prompt-file': ['--system-prompt'],
  '--resume': ['-r'],
  '--print': ['-p'],
});

export const OPTIONAL_VALUE = new Set(['--resume']);

const CLI_TIMEOUT_MS = 4000;
/**
 * A cold capability probe runs once per binary fingerprint. Enterprise Windows
 * machines need 12.25s for a first cold start under antivirus scanning (and
 * ~1.2s warm; a direct codeagentcli.exe is 2.3-2.75s), so the legacy 4s kill is
 * replaced by a per-callsite budget that stays strictly inside the Host's own
 * action deadline. This default only applies to callers that pass no
 * `timeoutMs`; every helper action states its own budget:
 *   serve-detect 7s (< Host detect 10s), runTurn 4.5s (< Host startTurn 10s),
 *   runCatalog 20s (< Host catalog 30s). A warm cache pays nothing at all.
 */
export const HELP_PROBE_TIMEOUT_MS = 30_000;
const MAX_CAPTURE_BYTES = 1024 * 1024;

/** Kill a spawned probe and every child it started; resolves once kill was attempted. */
export function killProcessTree(child, platform = process.platform) {
  const pid = child?.pid;
  if (!pid) return Promise.resolve();
  if (platform === 'win32') {
    return new Promise((resolve) => {
      try {
        execFile(
          'taskkill.exe',
          ['/PID', String(pid), '/T', '/F'],
          // Bounded: the awaited kill must never push a probe past its
          // callsite's Host deadline (7s + 1.5s stays under the 10s detect).
          { windowsHide: true, timeout: 1500 },
          () => resolve(),
        );
      } catch {
        resolve();
      }
    });
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // Already exited
  }
  return Promise.resolve();
}

function runBounded(command, args, { cwd, env, timeoutMs = CLI_TIMEOUT_MS }) {
  return new Promise((resolve) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    let child = null;
    // Set synchronously when the deadline fires. Killing the tree makes the
    // child emit `close`, so without this flag that event would win the race and
    // misreport a timed-out probe as a normal failure (wrong reason, wrong cache
    // record). The flag keeps the outcome deterministic.
    let expired = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    // Await the tree kill before settling so the caller never observes a
    // timed-out probe while its grandchildren are still alive (LL-055).
    const timer = setTimeout(() => {
      expired = true;
      void killProcessTree(child).then(() => {
        finish({ ok: false, stdout, stderr, timedOut: true });
      });
    }, timeoutMs);
    timer.unref?.();

    try {
      child = spawnCodeAgent(command, args, {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      finish({ ok: false, stdout: '', stderr: error?.message || String(error), timedOut: false });
      return;
    }

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => {
      if (stdout.length < MAX_CAPTURE_BYTES) stdout += chunk.slice(0, MAX_CAPTURE_BYTES - stdout.length);
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < MAX_CAPTURE_BYTES) stderr += chunk.slice(0, MAX_CAPTURE_BYTES - stderr.length);
    });
    child.once('error', (error) => {
      finish({ ok: false, stdout, stderr: error?.message || String(error), timedOut: expired });
    });
    child.once('close', (code) => {
      finish({ ok: !expired && code === 0, code, stdout, stderr, timedOut: expired });
    });
  });
}

/** Some CLI releases expose models without listing the command in help. */
export async function readCliModels(command, baseArgs, options) {
  const result = await runBounded(command, [...baseArgs, 'models', '-v'], options);
  if (!result.ok) return [];
  try {
    return modelOptions(JSON.parse(stripVTControlCharacters(result.stdout).trim()));
  } catch {
    return [];
  }
}

export function parseVersion(text) {
  return /\d+\.\d+(?:\.\d+)*(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?/.exec(String(text || ''))?.[0] || '';
}

export function flagListed(helpText, flag) {
  const escaped = flag.replace(/[-]/g, '\\-');
  return new RegExp(`(?:^|[\\s,])${escaped}(?:[\\s=,<\\[]|$)`, 'm').test(String(helpText || ''));
}

function helpListsCommand(helpText, command) {
  const name = String(command ?? '');
  if (!name) return false;
  const startsWithName = new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\s|$)`);
  // Without a heading, require a bare name, an argument marker or a table separator.
  const tableRow = new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|\\t|\\s{2,}|\\s+(?:\\[|<|-))`);
  // A wrapped description can start with the command name in the description column.
  let section = 'compact';
  let column = Infinity;
  for (const line of stripVTControlCharacters(String(helpText ?? '')).split(/\r?\n/)) {
    const row = line.trim();
    if (!row || /^(?:usage|用法)\s*[:：]/i.test(row)) continue;
    const commands = /^(?:(?:available\s+)?(?:sub)?commands?|(?:可用)?子?命令(?:列表)?)\s*[:：]?$/i.test(row);
    if (commands || /^(?:options|flags|examples|选项|示例)$|[:：]$/i.test(row)) {
      section = commands ? 'commands' : 'other';
      column = Infinity;
      continue;
    }
    if (section === 'other') continue;
    const indent = line.search(/\S/);
    column = Math.min(column, indent);
    if (indent !== column || !startsWithName.test(row)) continue;
    if (section === 'commands' || tableRow.test(row)) return true;
  }
  return false;
}

export function helpSupportsServe(helpText) {
  return helpListsCommand(helpText, 'serve');
}

export function helpSupportsAuth(helpText) {
  return helpListsCommand(helpText, 'auth');
}

const BARE_ROW = /^(\s*)(?:-[a-z0-9],\s*)?--bare(?:([ \t]+)(.*)|$)/i;
const BARE_DESCRIPTION_START =
  /^(?:skip|skips|skipping|without|omit|omits|exclude|excludes|disable|disables|no)(?=\s|$|[.:：])|^(?:跳过|略过|不加载|不同步|禁用)/i;
const BARE_SKIP = /\b(?:skip(?:s|ped|ping)?|without|omit(?:s|ted|ting)?|exclude(?:s|d|ing)?|disable(?:s|d|ing)?|no)\b/i;
const BARE_PLUGIN_SYNC =
  /\bplugins?[\s-]+(?:sync(?:s|ed|ing)?|synchroni[sz](?:e[sd]?|ing|ation))\b|\bsync(?:hroni[sz]ation)?\s+(?:of\s+)?plugins?\b/i;
const BARE_PLUGIN_SYNC_ZH = /(?:跳过|略过|不(?:再)?(?:加载|同步)|禁用)[^。；;\n]{0,40}(?:插件(?:同步|加载)|plugin\s*sync)/i;
const BARE_UNSUPPORTED = [
  // Declarations that remove OAuth, credentials, login, API-key, or MCP support.
  /\b(?:oauth|credentials?|login|api[\s-]?key|mcp(?:\s+servers?)?)\b[^.;\n]{0,80}\b(?:not\s+(?:supported|available|allowed|loaded|used|kept)|unsupported|disabled|ignored|removed|unavailable)\b/i,
  /\b(?:not|never)\s+(?:support(?:s|ed)?|use[sd]?|load(?:s|ed)?|keep|keeps|allow(?:s|ed)?|work(?:s|ed)?)\b[^.;\n]{0,80}\b(?:oauth|credentials?|login|api[\s-]?key|mcp(?:\s+servers?)?)\b/i,
  /\bapi[\s-]?key\b[^.;\n]{0,40}\bonly\b|\bonly\s+(?:an?\s+)?api[\s-]?key\b|\brequires?\s+(?:an?\s+)?api[\s-]?key\b/i,
  /\b(?:disable[sd]?|skips?|skipped|without|no)\b[^.;\n]{0,40}\bmcp(?:\s+servers?)?\b/i,
  /\bmcp(?:\s+servers?)?\b[^.;\n]{0,40}\b(?:disabled|skipped|ignored|not\s+loaded|not\s+supported|unavailable)\b/i,
  /(?:不支持|禁用|关闭|忽略|移除|跳过|不加载)[^。；;\n]{0,30}(?:OAuth|凭据|登录|MCP)/i,
  /(?:OAuth|凭据|登录|MCP)[^。；;\n]{0,30}(?:不支持|不可用|已禁用|被忽略|已移除|不加载)/i,
  /(?:仅|只)(?:支持|接受|使用)?[^。；;\n]{0,20}(?:API\s*(?:KEY|密钥))/i,
];

function bareClauseUnsupported(text) {
  return BARE_UNSUPPORTED.some((pattern) => pattern.test(String(text ?? '')));
}

function bareOptionDescription(helpText) {
  const lines = stripVTControlCharacters(String(helpText ?? '')).split(/\r?\n/);
  let section = 'compact';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const row = line.trim();
    if (!row || /^(?:usage|用法)\s*[:：]/i.test(row)) continue;
    if (/^(?:options?|flags?|选项)\s*[:：]?$/i.test(row)) {
      section = 'options';
      continue;
    }
    if (/^(?:(?:available\s+)?(?:sub)?commands?|(?:可用)?子?命令(?:列表)?)\s*[:：]?$/i.test(row)) {
      section = 'other';
      continue;
    }
    if (/^(?:examples?|示例)\s*[:：]?$/i.test(row) || /[:：]$/i.test(row)) {
      section = 'other';
      continue;
    }
    if (section === 'other') continue;
    const match = BARE_ROW.exec(line);
    if (!match) continue;
    const gap = match[2] ?? '';
    const first = (match[3] ?? '').trim();
    // A prose sentence such as "--bare is useful ..." has a single space and no option
    // description; a real row is either aligned or begins with an option verb.
    if (first && !gap.includes('\t') && gap.length < 2 && !BARE_DESCRIPTION_START.test(first)) continue;
    const description = [first];
    const indent = match[1].length;
    // A wrapped option description may continue on more-indented, non-option lines.
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j];
      if (!next.trim()) break;
      if (next.search(/\S/) <= indent || /^\s*--?[a-z]/i.test(next.trim())) break;
      description.push(next.trim());
    }
    return description.join(' ').trim();
  }
  return '';
}

/**
 * `--bare` is a print-mode capability, not a global default. It only qualifies when the
 * successfully read help declares a standalone zero-arity option and its own description
 * says plugin sync is skipped. Prose, aliases, wrapped mentions, and auth/MCP removal
 * declarations never qualify. Callers still pass every flag their turn needs.
 */
export function helpSupportsBare(helpText, { requiredFlags = [] } = {}) {
  const text = stripVTControlCharacters(String(helpText ?? ''));
  if (!text.trim()) return false;
  const description = bareOptionDescription(text);
  if (!description || /^[<[=]/.test(description)) return false;
  const skipZone = /[.;\n]/.test(description)
    ? description.split(/[.;\n]+/).some((clause) => BARE_SKIP.test(clause) && BARE_PLUGIN_SYNC.test(clause))
    : BARE_SKIP.test(description) && BARE_PLUGIN_SYNC.test(description);
  if (!skipZone && !BARE_PLUGIN_SYNC_ZH.test(description)) return false;
  if (bareClauseUnsupported(description)) return false;
  // A note that names bare mode inherits the same compatibility boundary.
  for (const line of text.split(/\r?\n/)) {
    if (/\bbare\b/i.test(line) && bareClauseUnsupported(line)) return false;
  }
  return requiredFlags.every((flag) => flagListed(text, flag));
}

/**
 * Parse the structured auth-status receipt. The CLI must emit a JSON object with a strict
 * boolean `loggedIn`; only the compatible exit-code pairs prove a state:
 * exit 0 + true, and exit 0/1 + false. Everything else is unknown and keeps legacy behavior.
 */
export function parseAuthStatus(stdout, code) {
  const text = stripVTControlCharacters(String(stdout ?? '')).trim();
  if (!text) return null;
  const candidates = [text, ...text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)];
  for (const candidate of candidates.reverse()) {
    let value;
    try {
      value = JSON.parse(candidate);
    } catch {
      continue;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    if (typeof value.loggedIn !== 'boolean') continue;
    if (value.loggedIn && code === 0) return true;
    if (!value.loggedIn && (code === 0 || code === 1)) return false;
    return null;
  }
  return null;
}

/**
 * Run the read-only `auth status` probe. Only command, base args, cwd and env are used;
 * stdin is ignored and the captured output never leaves this function.
 */
export async function probeAuthStatus(command, baseArgs = [], { cwd, env, timeoutMs = CLI_TIMEOUT_MS } = {}) {
  if (!(timeoutMs > 0)) return { state: 'unknown', reason: 'auth_status_timeout' };
  const result = await runBounded(command, [...baseArgs, 'auth', 'status'], { cwd, env, timeoutMs });
  if (result.timedOut) return { state: 'unknown', reason: 'auth_status_timeout' };
  const loggedIn = parseAuthStatus(result.stdout, result.code);
  if (loggedIn === true) return { state: 'logged-in' };
  if (loggedIn === false) return { state: 'logged-out' };
  return {
    state: 'unknown',
    reason: result.code !== 0 ? 'auth_status_failed' : 'auth_status_unrecognized',
  };
}

/**
 * A confirmed logout wins over cached accounts, settings, model catalogs and stale profile
 * files. An explicit API-key/gateway configuration stays usable without an interactive login.
 * Unknown/unsupported probes keep the legacy local-snapshot compatibility.
 */
export function resolveLoginState(auth, local = {}) {
  if (auth?.state === 'logged-in') return 'ready';
  if (auth?.state === 'logged-out') {
    return local.hasApiKey ? 'ready' : 'login-required-confirmed';
  }
  return local.hasCredentials ? 'ready' : 'login-required';
}

/**
 * Legacy combined probe: `--version` and `--help` in parallel (plus optional
 * model/auth reads) under the 4s budget. It is kept for explicit callers and
 * contract tests only. Detection must never use it: version and login come from
 * files, and support flags come from resolveHelpCapabilities().
 */
export async function probeCliCapabilities(
  command,
  baseArgs = [],
  { cwd, env, timeoutMs = CLI_TIMEOUT_MS, checkModels = false, checkAuth = false } = {},
) {
  const deadline = Date.now() + timeoutMs;
  const [verRes, helpRes] = await Promise.all([
    runBounded(command, [...baseArgs, '--version'], { cwd, env, timeoutMs }),
    runBounded(command, [...baseArgs, '--help'], { cwd, env, timeoutMs }),
  ]);
  const helpText = stripVTControlCharacters([helpRes.stdout, helpRes.stderr].filter(Boolean).join('\n'));
  if (/^\s*Usage:\s+node(?:\.exe)?\s+\[options\]/im.test(helpText)) {
    return {
      reachable: false,
      version: '',
      help: '',
      supportsServe: false,
      supportsAuth: false,
      reason: 'codeagent_cli_entry_missing',
    };
  }
  const usableHelp = /(?:^|\s)--[a-z]/m.test(helpText) ? helpText : '';
  const helpOk = helpRes.ok && Boolean(usableHelp);
  const version = parseVersion(verRes.stdout || verRes.stderr || helpText);
  let reachable = Boolean(verRes.ok || helpRes.ok || version || usableHelp);
  // Some Windows launchers reject metadata flags but expose a usable model catalog.
  // Stay inside the original probe budget and never infer serve/auth support from the model list.
  let remaining = deadline - Date.now();
  if (!reachable && checkModels && remaining > 0) {
    reachable = (await readCliModels(command, baseArgs, { cwd, env, timeoutMs: remaining })).length > 0;
    remaining = deadline - Date.now();
  }
  const supportsAuth = helpSupportsAuth(helpRes.ok ? helpText : usableHelp);
  // The auth check shares the same deadline, so serial probes never exceed the original budget.
  const auth =
    checkAuth && reachable && supportsAuth
      ? await probeAuthStatus(command, baseArgs, { cwd, env, timeoutMs: remaining })
      : undefined;
  return {
    reachable,
    ...(!reachable && (verRes.timedOut || helpRes.timedOut) ? { reason: 'native_probe_timeout' } : {}),
    version,
    help: usableHelp,
    helpOk,
    supportsServe: helpSupportsServe(helpRes.ok ? helpText : usableHelp),
    supportsAuth,
    ...(auth ? { auth } : {}),
  };
}

/**
 * The one cold probe: a single `--help` invocation. `--version` and
 * `auth status` are deliberately not spawned: the version comes from file
 * metadata and the login state from local files, so a slow machine never pays
 * three process starts (or a 4s misjudgement) for a capability read.
 */
export async function probeCliHelp(command, baseArgs = [], { cwd, env, timeoutMs = HELP_PROBE_TIMEOUT_MS } = {}) {
  const startedAt = performance.now();
  const result = await runBounded(command, [...baseArgs, '--help'], { cwd, env, timeoutMs });
  const probeMs = Math.round(performance.now() - startedAt);
  const text = stripVTControlCharacters([result.stdout, result.stderr].filter(Boolean).join('\n'));
  if (/^\s*Usage:\s+node(?:\.exe)?\s+\[options\]/im.test(text)) {
    // Node itself answered: the configured launcher lost its client script.
    return {
      reachable: false,
      timedOut: false,
      help: '',
      helpOk: false,
      supportsServe: false,
      supportsAuth: false,
      version: '',
      reason: 'codeagent_cli_entry_missing',
      probeMs,
      spawns: 1,
    };
  }
  const usableHelp = /(?:^|\s)--[a-z]/m.test(text) ? text : '';
  const version = parseVersion(text);
  const reachable = Boolean(result.ok || version || usableHelp);
  const helpSource = result.ok ? text : usableHelp;
  return {
    reachable,
    timedOut: result.timedOut === true,
    help: usableHelp,
    helpOk: result.ok === true && Boolean(usableHelp),
    supportsServe: helpSupportsServe(helpSource),
    supportsAuth: helpSupportsAuth(helpSource),
    version,
    reason: result.timedOut ? 'native_probe_timeout' : reachable ? '' : 'codeagent_cli_unreachable',
    probeMs,
    spawns: 1,
  };
}

/**
 * Cache-first capability read for a resolved binary. A valid fingerprint record
 * costs one stat plus one small file read and zero child processes; only a new
 * or upgraded binary pays the single wide-budget `--help` probe.
 */
export async function resolveHelpCapabilities(
  command,
  baseArgs = [],
  { cwd, env, timeoutMs, cacheDir, cache = true } = {},
) {
  const startedAt = performance.now();
  const dir = cacheDir ?? capabilityCacheDir(env);
  const fingerprint = fingerprintBinary(command, baseArgs);
  if (cache && fingerprint) {
    const cached = readCapabilityCache(fingerprint, { dir });
    if (cached) {
      return { ...cached, cacheHit: true, probeMs: Math.round(performance.now() - startedAt), spawns: 0 };
    }
  }
  const probe = await probeCliHelp(command, baseArgs, {
    cwd,
    env,
    timeoutMs: timeoutMs ?? HELP_PROBE_TIMEOUT_MS,
  });
  // A timeout is stored too, with the cache module's 60s short negative TTL: a
  // machine that stays 12s+ slow without a restart must not make the user wait
  // the full budget on every settings-page detect, while the next automatic
  // retry after the TTL (or any warm machine) heals it immediately.
  if (cache && fingerprint) writeCapabilityCache(fingerprint, probe, { dir });
  return {
    help: probe.help,
    helpOk: probe.helpOk,
    supportsServe: probe.supportsServe,
    supportsAuth: probe.supportsAuth,
    version: probe.version,
    timedOut: probe.timedOut,
    reason: probe.reason,
    cacheHit: false,
    probeMs: probe.probeMs,
    spawns: probe.spawns,
  };
}

/** Drop CLI flags absent from `--help`, keeping their arguments aligned. If help is empty, return args unchanged. */
export function filterCliArgs(args, helpText) {
  if (!helpText) return { args: args.slice(), dropped: [] };
  const out = [];
  const dropped = [];
  for (let i = 0; i < args.length; i++) {
    const raw = String(args[i]);
    const eqIdx = raw.indexOf('=');
    const flag = eqIdx > 0 && raw.startsWith('--') ? raw.slice(0, eqIdx) : raw;
    const known = Object.prototype.hasOwnProperty.call(ARITY, flag) || OPTIONAL_VALUE.has(flag);
    const candidates = [flag, ...(ALIASES[flag] || [])];
    if (!known || candidates.some((candidate) => flagListed(helpText, candidate))) {
      out.push(args[i]);
      continue;
    }
    dropped.push(flag);
    if (eqIdx > 0) continue;
    if (OPTIONAL_VALUE.has(flag)) {
      if (i + 1 < args.length && !String(args[i + 1]).startsWith('-')) i++;
      continue;
    }
    const arity = ARITY[flag];
    if (arity === 'many') {
      while (i + 1 < args.length && !String(args[i + 1]).startsWith('--')) i++;
    } else {
      i += arity;
    }
  }
  return { args: out, dropped };
}
