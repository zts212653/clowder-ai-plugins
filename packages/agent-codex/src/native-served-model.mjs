import { createInterface } from 'node:readline';

/**
 * F319 Served Model Provenance.
 *
 * The ChatGPT backend does not send the `openai-model` header that Codex uses
 * to raise its reroute warning, so the only place the upstream declares which
 * model actually answered is the Responses API object (`response.created` /
 * `response.completed` / `response.failed` → `response.model`). Stock Codex
 * 0.155.1 exposes those objects on stderr in two ways:
 *
 * - HTTPS transport: `RUST_LOG=codex_api::sse::responses=trace` prints one
 *   `SSE event: {...}` line per event.
 * - builtin websocket transport (Phase B.2): `RUST_LOG=tungstenite::protocol=trace`
 *   prints one `Received message {...}` line per frame. Frames also include
 *   `codex.response.metadata` whose `headers` carry the per-turn sticky-routing
 *   token `x-codex-turn-state` and the safety-buffering headers.
 *
 * These traces provide the model declared by the upstream for a response.
 */
export const CODEX_SERVED_MODEL_RUST_LOG_DIRECTIVE = 'codex_api::sse::responses=trace';
/** Phase B.2: websocket frames are only visible through tungstenite's protocol trace. */
export const CODEX_SERVED_MODEL_WS_RUST_LOG_DIRECTIVE = 'tungstenite::protocol=trace';
export const CODEX_SERVED_MODEL_RUST_LOG_DIRECTIVES = [
  CODEX_SERVED_MODEL_RUST_LOG_DIRECTIVE,
  CODEX_SERVED_MODEL_WS_RUST_LOG_DIRECTIVE,
];
/**
 * `codex exec` only falls back to its own default filter when RUST_LOG is
 * unset, so an observation-only directive would silence every other crate's
 * error logs. Mirror the CLI default (`EXEC_DEFAULT_LOG_FILTER`, 0.155.1) and
 * add the trace directives on top.
 */
export const CODEX_SERVED_MODEL_RUST_LOG_DEFAULT = `error,opentelemetry_sdk=off,opentelemetry_otlp=off,${CODEX_SERVED_MODEL_RUST_LOG_DIRECTIVES.join(',')}`;
export const CODEX_SERVED_MODEL_SOURCES = ['sse_response_object', 'ws_response_object'];
/** Phase A name for the HTTPS source; the source now follows the transport. */
export const CODEX_SERVED_MODEL_SOURCE = 'sse_response_object';
const SSE_EVENT_MARKER = 'SSE event: ';
const WS_FRAME_MARKER = 'tungstenite::protocol: Received message ';
const OBSERVED_EVENT_TYPES = new Set(['response.created', 'response.completed', 'response.failed']);
const METADATA_FRAME_TYPES = new Set(['codex.response.metadata', 'response.metadata']);
/**
 * A metadata frame precedes its own `response.created` by ~150 ms on the same
 * stream. Older pending frames are never attributed to a later response.
 */
export const CODEX_UPSTREAM_METADATA_ATTACH_WINDOW_MS = 5_000;
/** The native observer owns trace lines. Only ordinary diagnostic levels can leave the parser. */
export function retainCodexDiagnosticLine(line) {
  return !/\bTRACE\b/.test(line.replace(ANSI_SGR_PATTERN, ''));
}
/**
 * Phase B.4: `codex app-server` never turns its fmt layer's ANSI colours off
 * (`codex exec` does when stderr is not a tty), so on the production carrier the
 * target and the `:` arrive split by SGR escapes and the websocket marker never
 * matched — the "app-server surfaces no frames" conclusion of Phase B.3 was this.
 * Stripping every SGR sequence is safe: a well-formed JSON payload cannot carry a
 * raw ESC (JSON escapes it as `\u001b`).
 */
const ANSI_SGR_PATTERN = /\u001b\[[0-9;]*m/g;
function extractTracePayload(rawLine) {
  const line = rawLine.includes('\u001b') ? rawLine.replace(ANSI_SGR_PATTERN, '') : rawLine;
  const ws = line.indexOf(WS_FRAME_MARKER);
  if (ws >= 0) return { raw: line.slice(ws + WS_FRAME_MARKER.length).trim(), source: 'ws_response_object' };
  const sse = line.indexOf(SSE_EVENT_MARKER);
  if (sse >= 0) return { raw: line.slice(sse + SSE_EVENT_MARKER.length).trim(), source: 'sse_response_object' };
  return undefined;
}
/**
 * Parse one stderr line from either transport. Returns `undefined` for
 * anything that is not a complete, well-formed frame we understand: that is
 * the "unobserved" state, never a default value.
 */
export function parseCodexUpstreamTraceLine(line) {
  const payload = extractTracePayload(line);
  if (!payload || !payload.raw.startsWith('{')) return undefined;
  let parsed;
  try {
    parsed = JSON.parse(payload.raw);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || typeof parsed.type !== 'string') return undefined;
  if (METADATA_FRAME_TYPES.has(parsed.type)) {
    return { kind: 'metadata', frame: metadataFrameFromHeaders(isRecord(parsed.headers) ? parsed.headers : {}) };
  }
  if (!OBSERVED_EVENT_TYPES.has(parsed.type)) return undefined;
  const response = parsed.response;
  if (!isRecord(response)) return undefined;
  const responseId = response.id;
  const servedModel = response.model;
  if (typeof responseId !== 'string' || responseId.length === 0) return undefined;
  if (typeof servedModel !== 'string' || servedModel.length === 0) return undefined;
  const promptCacheKey = typeof response.prompt_cache_key === 'string' ? response.prompt_cache_key : undefined;
  return {
    kind: 'observation',
    observation: {
      eventType: parsed.type,
      responseId,
      servedModel,
      source: payload.source,
      ...(promptCacheKey ? { promptCacheKey } : {}),
      ...(typeof response.safety_buffering === 'boolean' ? { safetyBuffering: response.safety_buffering } : {}),
    },
  };
}
/** Observation-only view of a trace line (Phase A callers). */
export function parseCodexSseTraceLine(line) {
  const parsed = parseCodexUpstreamTraceLine(line);
  return parsed?.kind === 'observation' ? parsed.observation : undefined;
}
function metadataFrameFromHeaders(headers) {
  const frame = {};
  const turnState = headerString(headers, 'x-codex-turn-state');
  if (turnState !== undefined) frame.turnStateLength = turnState.length;
  const enabled = headerString(headers, 'x-codex-safety-buffering-enabled');
  if (enabled === 'true' || enabled === 'false') frame.safetyBufferingEnabled = enabled === 'true';
  const faster = headerString(headers, 'x-codex-safety-buffering-faster-model');
  if (faster) frame.safetyBufferingFasterModel = faster;
  return frame;
}
function headerString(headers, name) {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name && typeof value === 'string') return value;
  }
  return undefined;
}
/** `response.completed` follows `response.created` for the same id; keep what only one of them carried. */
function mergeSameResponse(previous, next) {
  if (!previous || previous.responseId !== next.responseId) return next;
  const upstream = next.upstream ?? previous.upstream;
  const safetyBuffering = next.safetyBuffering ?? previous.safetyBuffering;
  return {
    ...next,
    ...(upstream ? { upstream } : {}),
    ...(safetyBuffering !== undefined ? { safetyBuffering } : {}),
  };
}
export function snapshotFromObservation(observation) {
  const upstream = observation.upstream;
  return {
    servedModel: observation.servedModel,
    servedResponseId: observation.responseId,
    servedModelSource: observation.source,
    ...(upstream?.turnStateLength !== undefined ? { upstreamTurnStateLength: upstream.turnStateLength } : {}),
    ...(upstream?.safetyBufferingFasterModel
      ? { upstreamSafetyBufferingFasterModel: upstream.safetyBufferingFasterModel }
      : {}),
    ...(observation.safetyBuffering !== undefined ? { upstreamSafetyBuffering: observation.safetyBuffering } : {}),
  };
}
function takePendingMetadata(pending, at) {
  if (!pending || pending.ambiguous) return undefined;
  if (at - pending.at > CODEX_UPSTREAM_METADATA_ATTACH_WINDOW_MS) return undefined;
  return pending.frame;
}
function pushPendingMetadata(pending, frame, at) {
  const stillPending = !!pending && at - pending.at <= CODEX_UPSTREAM_METADATA_ATTACH_WINDOW_MS;
  return { frame, at, ambiguous: stillPending };
}
/**
 * One tracker per `codex exec` process: a single turn, so a metadata frame
 * always belongs to the next response on the same stderr.
 */
export function createCodexServedModelTracker(options) {
  const now = options?.now ?? Date.now;
  let latest;
  let pending;
  let count = 0;
  return {
    onStderrLine(line) {
      const parsed = parseCodexUpstreamTraceLine(line);
      if (!parsed) return;
      const at = now();
      if (parsed.kind === 'metadata') {
        // A single process never runs two turns at once: the newest frame is the one that matters.
        pending = { frame: parsed.frame, at, ambiguous: false };
        return;
      }
      const upstream = takePendingMetadata(pending, at);
      pending = undefined;
      latest = mergeSameResponse(latest, upstream ? { ...parsed.observation, upstream } : parsed.observation);
      count += 1;
      return latest;
    },
    snapshot() {
      return latest ? snapshotFromObservation(latest) : undefined;
    },
    latest: () => latest,
    observationCount: () => count,
  };
}
export const DEFAULT_CODEX_HOST_SERVED_MODEL_MAX_ENTRIES = 2000;
export function createCodexHostServedModelRegistry(options) {
  const maxEntries = options?.maxEntries ?? DEFAULT_CODEX_HOST_SERVED_MODEL_MAX_ENTRIES;
  const now = options?.now ?? Date.now;
  const entries = new Map();
  let pending;
  return {
    ingestStderrLine(line) {
      const parsed = parseCodexUpstreamTraceLine(line);
      if (!parsed) return;
      const at = now();
      if (parsed.kind === 'metadata') {
        pending = pushPendingMetadata(pending, parsed.frame, at);
        return;
      }
      const upstream = takePendingMetadata(pending, at);
      pending = undefined;
      const observation = upstream ? { ...parsed.observation, upstream } : parsed.observation;
      if (!observation.promptCacheKey) return;
      const merged = mergeSameResponse(entries.get(observation.promptCacheKey), observation);
      // Re-insert so Map iteration order doubles as recency for eviction.
      entries.delete(observation.promptCacheKey);
      entries.set(observation.promptCacheKey, { ...merged, observedAt: at });
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
      return entries.get(observation.promptCacheKey);
    },
    lookup(codexThreadId, sinceMs) {
      const entry = entries.get(codexThreadId);
      if (!entry) return undefined;
      if (sinceMs !== undefined && entry.observedAt < sinceMs) return undefined;
      return entry;
    },
    size: () => entries.size,
  };
}
/** Process-wide registry fed by every Codex app-server host's stderr. */
export function snapshotFromHostEntry(entry) {
  return snapshotFromObservation(entry);
}
/** Add the trace directives to an operator-supplied RUST_LOG without clobbering it. */
export function mergeRustLogDirective(existing) {
  const current = (existing ?? '').trim();
  if (!current) return CODEX_SERVED_MODEL_RUST_LOG_DEFAULT;
  const parts = current.split(',').map((part) => part.trim());
  const missing = CODEX_SERVED_MODEL_RUST_LOG_DIRECTIVES.filter((directive) => !parts.includes(directive));
  if (missing.length === 0) return current;
  return `${current},${missing.join(',')}`;
}
function isRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function prepareNativeDiagnostics(env) {
  const enabled = env.CLOWDER_AGENT_OBSERVE_SERVED_MODEL === '1';
  delete env.CLOWDER_AGENT_OBSERVE_SERVED_MODEL;
  if (enabled) env.RUST_LOG = mergeRustLogDirective(env.RUST_LOG);
  return enabled;
}

export const codexServedModelPrefix = 'agent-adapter:served-model:';

export async function forwardNativeDiagnostics(stderr, carrier, observe,
  publish = facts => process.stderr.write(codexServedModelPrefix + JSON.stringify(facts) + '\n')) {
  const update = !observe
    ? undefined
    : carrier === 'exec'
      ? createCodexServedModelTracker().onStderrLine
      : createCodexHostServedModelRegistry().ingestStderrLine;
  for await (const line of createInterface({ input: stderr })) {
    if (line.length > 32_768 || line.startsWith(codexServedModelPrefix)) continue;
    const latest = update?.(line);
    if (latest) {
      const facts = {
        ...snapshotFromObservation(latest),
        provider: 'codex',
        carrier,
        eventType: latest.eventType,
        ...(latest.promptCacheKey && { nativeSessionId: latest.promptCacheKey }),
      };
      await publish(facts);
    }
    if (retainCodexDiagnosticLine(line)) process.stderr.write(line + '\n');
  }
}
