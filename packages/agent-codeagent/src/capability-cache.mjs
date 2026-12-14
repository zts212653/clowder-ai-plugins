import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

/**
 * Capability probes are indexed by the resolved binary's file fingerprint
 * (path, mtime and size). A Windows npm shim is `node.exe <client script>`, so
 * the entry script is part of the fingerprint too: an upgraded client script
 * invalidates the record exactly like an upgraded executable. An upgrade or any
 * rewrite changes the fingerprint and silently invalidates the record; a
 * positive record then lives until the next upgrade. Failures and timeouts are
 * stored with a 60s TTL: a machine that stays slow until the next restart is
 * not re-probed on every settings-page visit (which would spend the whole
 * per-callsite budget each time), while the first retry after 60s — or a warm
 * machine — recovers. cli-detect never probes, so it is unaffected either way.
 *
 * The cache never lives in the user's `.cac` directory: the plugin owns a
 * private directory under the OS temp root, overridable for tests and ops.
 */
const SCHEMA = 1;
const NEGATIVE_TTL_MS = 60_000;
const CLOCK_SKEW_MS = 5_000;
const MAX_HELP_CHARS = 256 * 1024;
const MAX_VERSION_CHARS = 128;
const MAX_REASON_CHARS = 96;
const CACHE_DIR_ENV = 'CODEAGENT_CAPABILITY_CACHE_DIR';

let writeSeq = 0;

const cleanText = (value) => (typeof value === 'string' ? value.trim() : '');

function clip(value, max) {
  const text = typeof value === 'string' ? value : '';
  if (!text) return '';
  return text.length > max ? text.slice(0, max) : text;
}

function unquote(value) {
  return cleanText(value).replace(/^"|"$/g, '');
}

/** The plugin-private cache directory. Never the user's CodeAgent config directory. */
export function capabilityCacheDir(env = process.env) {
  const override = cleanText(env?.[CACHE_DIR_ENV]);
  if (override) return resolve(override);
  return join(tmpdir(), 'clowder-agent-codeagent', 'capability-cache');
}

function normalizePathValue(file) {
  const value = resolve(unquote(file));
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

const identityOf = (fingerprint) =>
  `${normalizePathValue(fingerprint.path)}\u0000${fingerprint.scriptPath ? normalizePathValue(fingerprint.scriptPath) : ''}`;

export function capabilityCacheKey(fingerprint) {
  return createHash('sha1').update(identityOf(fingerprint)).digest('hex').slice(0, 40);
}

export function capabilityCacheFile(fingerprint, { dir = capabilityCacheDir() } = {}) {
  return join(dir, `${capabilityCacheKey(fingerprint)}.json`);
}

/** Stat-only fingerprint of a candidate binary; never spawns or reads contents. */
export function fingerprintFile(file) {
  try {
    const stat = statSync(unquote(file));
    return stat.isFile() ? { mtimeMs: stat.mtimeMs, size: stat.size } : null;
  } catch {
    return null;
  }
}

/**
 * Fingerprint of the logical CLI: the resolved executable plus, for a node
 * launcher, the client script it runs. Both are stat-only reads, so building a
 * fingerprint never spawns anything.
 */
export function fingerprintBinary(command, baseArgs = []) {
  const file = unquote(command);
  if (!file) return null;
  const primary = fingerprintFile(file);
  if (!primary) return null;
  let scriptPath = '';
  let script = null;
  for (const arg of baseArgs) {
    if (typeof arg !== 'string' || !arg || !isAbsolute(arg)) continue;
    const candidate = fingerprintFile(arg);
    if (!candidate) continue;
    scriptPath = resolve(arg);
    script = candidate;
    break;
  }
  return {
    path: resolve(file),
    mtimeMs: primary.mtimeMs,
    size: primary.size,
    scriptPath,
    scriptMtimeMs: script?.mtimeMs ?? 0,
    scriptSize: script?.size ?? 0,
  };
}

function readJsonFile(file) {
  try {
    const raw = readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function matchesIdentity(record, fingerprint) {
  if (normalizePathValue(record.path) !== normalizePathValue(fingerprint.path)) return false;
  const recordedScript = typeof record.scriptPath === 'string' ? record.scriptPath : '';
  const targetScript = fingerprint.scriptPath || '';
  if (!recordedScript !== !targetScript) return false;
  if (!recordedScript) return true;
  return normalizePathValue(recordedScript) === normalizePathValue(targetScript);
}

/** Raw record for one binary, ignoring fingerprint and expiry (diagnostics/tests). */
export function readCapabilityCacheRecord(fingerprint, { dir = capabilityCacheDir() } = {}) {
  const record = readJsonFile(capabilityCacheFile(fingerprint, { dir }));
  if (!record || record.schema !== SCHEMA) return null;
  if (!matchesIdentity(record, fingerprint)) return null;
  return record;
}

/**
 * A valid record for this exact binary fingerprint. Failed and timed-out
 * records expire after NEGATIVE_TTL_MS (60s), so a machine that stays slow
 * until its next restart is not re-probed on every settings-page visit while
 * the first retry after the TTL still recovers.
 */
export function readCapabilityCache(
  fingerprint,
  { dir = capabilityCacheDir(), now = Date.now() } = {},
) {
  if (!fingerprint) return null;
  const record = readCapabilityCacheRecord(fingerprint, { dir });
  if (!record) return null;
  if (record.mtimeMs !== fingerprint.mtimeMs || record.size !== fingerprint.size) return null;
  if (fingerprint.scriptPath) {
    if (record.scriptMtimeMs !== fingerprint.scriptMtimeMs || record.scriptSize !== fingerprint.scriptSize) return null;
  }
  if (record.helpOk !== true || record.timedOut === true) {
    const probedAt = Number(record.probedAt);
    if (!Number.isFinite(probedAt)) return null;
    if (probedAt - now > CLOCK_SKEW_MS || now - probedAt > NEGATIVE_TTL_MS) return null;
  }
  return {
    help: typeof record.help === 'string' ? record.help : '',
    helpOk: record.helpOk === true,
    supportsServe: record.supportsServe === true,
    supportsAuth: record.supportsAuth === true,
    version: cleanText(record.version),
    timedOut: record.timedOut === true,
    reason: cleanText(record.reason),
    probedAt: Number(record.probedAt) || 0,
  };
}

/**
 * Persist one probe result with an atomic replace, so two helpers probing the
 * same binary never interleave a half-written JSON document. Best effort: a
 * read-only or full disk only loses the optimization.
 */
export function writeCapabilityCache(
  fingerprint,
  caps,
  { dir = capabilityCacheDir(), now = Date.now() } = {},
) {
  if (!fingerprint) return null;
  const record = {
    schema: SCHEMA,
    path: fingerprint.path,
    scriptPath: fingerprint.scriptPath || '',
    scriptMtimeMs: fingerprint.scriptMtimeMs ?? 0,
    scriptSize: fingerprint.scriptSize ?? 0,
    mtimeMs: fingerprint.mtimeMs,
    size: fingerprint.size,
    probedAt: now,
    help: clip(caps?.help, MAX_HELP_CHARS),
    helpOk: caps?.helpOk === true,
    supportsServe: caps?.supportsServe === true,
    supportsAuth: caps?.supportsAuth === true,
    version: clip(caps?.version, MAX_VERSION_CHARS),
    timedOut: caps?.timedOut === true,
    reason: clip(caps?.reason, MAX_REASON_CHARS),
  };
  const key = capabilityCacheKey(fingerprint);
  let temp = '';
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    temp = join(dir, `.${key}.${process.pid}.${writeSeq++}.tmp`);
    writeFileSync(temp, JSON.stringify(record), { encoding: 'utf8', mode: 0o600 });
    // rename() replaces atomically on the same volume, including on Windows.
    renameSync(temp, join(dir, `${key}.json`));
  } catch {
    if (temp) {
      try {
        unlinkSync(temp);
      } catch {
        // The temp file never existed or is already gone.
      }
    }
    return null;
  }
  return record;
}
