/**
 * Operator-facing detection diagnostics. The frame channel (stdout) is a strict
 * Host contract, so this goes to stderr only, is built from a closed set of
 * fields, and never receives captured CLI output or environment/credential
 * material.
 */
const DETECT_FIELDS = new Set([
  'carrier',
  'status',
  'resolvedPath',
  'directExe',
  'cacheHit',
  'versionSource',
  'probeMs',
  'timedOut',
  'reason',
  'loginSource',
  'spawns',
]);

const MAX_TEXT_CHARS = 400;

function safeValue(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return Math.round(value);
  if (typeof value === 'string') {
    const text = value.replace(/[\r\n\u0000]/g, ' ').trim();
    return text.length > MAX_TEXT_CHARS ? `${text.slice(0, MAX_TEXT_CHARS)}...` : text;
  }
  return undefined;
}

export function detectDiagnostic(fields = {}) {
  const out = {};
  for (const [key, value] of Object.entries(fields)) {
    if (!DETECT_FIELDS.has(key)) continue;
    const safe = safeValue(value);
    if (safe !== undefined && safe !== '') out[key] = safe;
  }
  return out;
}

export function writeDetectDiagnostic(carrier, fields = {}) {
  try {
    const payload = { carrier, ...detectDiagnostic(fields) };
    process.stderr.write(`[agent-codeagent] detect ${JSON.stringify(payload)}\n`);
  } catch {
    // Diagnostics must never break detection.
  }
}
