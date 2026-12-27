// Pure ACP <-> ZCode Protocol mappings. No I/O, so every rule here is unit-tested.
import { RPC, RpcError } from './rpc.mjs';

export const MODEL_CONFIG_ID = 'model';
export const THOUGHT_CONFIG_ID = 'thought_level';

/** ZCode permission modes, strictest first. `guarded` is yolo plus a check on dangerous commands. */
export const ZCODE_MODES = Object.freeze([
  { id: 'plan', name: 'Plan', description: 'Read-only planning; no edits or commands.' },
  { id: 'build', name: 'Build', description: 'Asks before tools with side effects (default).' },
  { id: 'edit', name: 'Edit', description: 'File edits run without asking; other side effects ask.' },
  { id: 'guarded', name: 'Guarded', description: 'Runs everything; asks only for commands judged dangerous.' },
  { id: 'yolo', name: 'YOLO', description: 'Runs every tool without asking.' },
]);
export const ZCODE_MODE_IDS = Object.freeze(ZCODE_MODES.map((mode) => mode.id));

/** Tools removed from every session unless the operator passes --deny-tools. */
export const DEFAULT_DENIED_TOOLS = Object.freeze([
  'Agent', // subagent sessions carry their own sessionId; the Host cancels their permission requests
  'SendMessage', // messaging between subagents
  'AskUserQuestion', // needs interaction/requestUserInput, which ACP has no channel for
  'EnterPlanMode', // the Host owns the session mode
  'ExitPlanMode',
  'CronCreate', // ZCode-side schedules would run outside Clowder
  'CronDelete',
  'CronList',
  'CronUpdate',
]);

/** Denying all of these for a turn makes ZCode wait for MCP servers first (see the bridge's prompt). */
export const BLOCKING_MCP_DENYLIST = Object.freeze(['CronCreate', 'CronUpdate', 'CronDelete']);

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonEmpty = (value) => typeof value === 'string' && value.trim().length > 0;

// ─── Model / thought-level configuration ─────────────────────────────────────

/** Opaque ACP value for a ZCode model ref. A JSON pair keeps provider ids containing "/" lossless. */
export function modelValue(ref) {
  return JSON.stringify([ref.providerId, ref.modelId]);
}

/**
 * Resolve an ACP model value against the models ZCode reports.
 * Accepts the JSON pair this bridge advertises, "provider/model", or a bare model id. A bare id
 * several providers offer means the session's current provider (`currentProviderId`), so syncing
 * another provider later does not break a stored choice. `anyProvider` is for a process bound to
 * one key: a choice stored under another provider then means that model on the bound key.
 */
export function resolveModelRef(value, available, { currentProviderId, anyProvider = false } = {}) {
  const refs = (available ?? []).map((model) => model?.ref).filter((ref) => isRecord(ref));
  const pick = (predicate) => {
    const matches = refs.filter(predicate);
    return matches.length === 1 ? matches[0] : undefined;
  };
  if (!nonEmpty(value)) return undefined;
  let pair;
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed) && parsed.length === 2) pair = parsed;
  } catch {
    // not the JSON form
  }
  const exact = pick((ref) => (pair ? ref.providerId === pair[0] && ref.modelId === pair[1] : `${ref.providerId}/${ref.modelId}` === value));
  if (exact) return exact;
  if (pair) return anyProvider ? pick((ref) => ref.modelId === pair[1]) : undefined;
  return (
    pick((ref) => ref.modelId === value) ??
    pick((ref) => ref.modelId === value && ref.providerId === currentProviderId) ??
    (anyProvider ? pick((ref) => value.endsWith(`/${ref.modelId}`)) : undefined)
  );
}

const thoughtLevels = (model) => (model?.reasoning?.levels ?? []).map((level) => level?.value).filter(nonEmpty);

/** Reasoning level to send with a model switch: keep the current one if the model offers it. */
export function reasoningLevelFor(model, currentLevel) {
  const levels = thoughtLevels(model);
  if (levels.length === 0) return undefined;
  if (nonEmpty(currentLevel) && levels.includes(currentLevel)) return currentLevel;
  if (nonEmpty(model?.reasoning?.defaultLevel) && levels.includes(model.reasoning.defaultLevel)) {
    return model.reasoning.defaultLevel;
  }
  return levels[0];
}

export function buildConfigOptions(settings) {
  const options = [];
  const available = (settings?.model?.available ?? []).filter((model) => isRecord(model?.ref));
  if (available.length > 0) {
    const current = settings?.model?.current;
    options.push({
      id: MODEL_CONFIG_ID,
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: isRecord(current) && nonEmpty(current.modelId) ? modelValue(current) : '',
      options: available.map((model) => ({
        value: modelValue(model.ref),
        name: nonEmpty(model.label) ? model.label : model.ref.modelId,
        ...(nonEmpty(model.providerLabel) ? { description: model.providerLabel } : {}),
        // Per-model thinking levels: the thought_level option below only covers the current model.
        _meta: { zcode: { thoughtLevels: thoughtLevels(model), defaultThoughtLevel: reasoningLevelFor(model) ?? null } },
      })),
    });
  }
  const levels = (settings?.thoughtLevel?.available ?? []).filter((level) => nonEmpty(level?.value));
  if (settings?.thoughtLevel?.enabled && levels.length > 0) {
    options.push({
      id: THOUGHT_CONFIG_ID,
      name: 'Thinking',
      category: 'thought_level',
      type: 'select',
      currentValue: nonEmpty(settings.thoughtLevel.current) ? settings.thoughtLevel.current : '',
      options: levels.map((level) => ({ value: level.value, name: nonEmpty(level.label) ? level.label : level.value })),
    });
  }
  return options;
}

export function buildModes(settings) {
  const current = settings?.mode?.current;
  return {
    currentModeId: ZCODE_MODE_IDS.includes(current) ? current : 'build',
    availableModes: ZCODE_MODES.map((mode) => ({ ...mode })),
  };
}

// ─── Session inputs ───────────────────────────────────────────────────────────

/**
 * ZCode validates mcpServers with strict schemas, so unknown keys (for example Host
 * provenance such as `hostSource`) would reject the whole session/create. Rebuild
 * each entry from the fields both protocols define.
 */
export function toZcodeMcpServers(servers) {
  if (servers === undefined || servers === null) return [];
  if (!Array.isArray(servers)) throw new RpcError(RPC.INVALID_PARAMS, 'mcpServers must be an array');
  const pairs = (list, field) =>
    (Array.isArray(list) ? list : []).map((entry, index) => {
      if (!isRecord(entry) || !nonEmpty(entry.name) || typeof entry.value !== 'string') {
        throw new RpcError(RPC.INVALID_PARAMS, `mcpServers ${field}[${index}] must be {name, value}`);
      }
      return { name: entry.name, value: entry.value };
    });
  return servers.map((server, index) => {
    if (!isRecord(server) || !nonEmpty(server.name)) {
      throw new RpcError(RPC.INVALID_PARAMS, `mcpServers[${index}] needs a name`);
    }
    if (server.type === 'http' || server.type === 'sse') {
      if (!nonEmpty(server.url)) throw new RpcError(RPC.INVALID_PARAMS, `mcpServers[${index}] needs a url`);
      return { name: server.name, type: server.type, url: server.url, headers: pairs(server.headers, 'headers') };
    }
    if (server.type !== undefined && server.type !== 'stdio') {
      throw new RpcError(RPC.INVALID_PARAMS, `mcpServers[${index}] has unsupported type ${JSON.stringify(server.type)}`);
    }
    if (!nonEmpty(server.command)) throw new RpcError(RPC.INVALID_PARAMS, `mcpServers[${index}] needs a command`);
    const args = Array.isArray(server.args) ? server.args.map(String) : [];
    return { name: server.name, command: server.command, args, env: pairs(server.env, 'env') };
  });
}

const IMAGE_MIME = /^image\/[a-z0-9.+-]+$/i;
// Standard padded base64 (RFC 4648), as Buffer#toString('base64') writes it: whole 4-character groups,
// with at most two '=' and only at the end. The alphabet alone would pass undecodable data such as 'A'.
// (No alternation after the greedy class, so a bad tail on a 14 MB string fails in ~60 ms instead of ~260 ms.)
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const isBase64 = (data) => data.length % 4 === 0 && BASE64.test(data);

/**
 * ACP prompt blocks -> ZCode session/send `content` and `attachments`. Text (and embedded
 * text resources) joins into `content`; each image becomes a protocol attachment
 * `{kind:'image', mimeType, dataBase64, filename?}`, which ZCode resizes and hands to the model,
 * or replaces with a text placeholder when the model takes no images. (session/send silently
 * drops attachments without `kind`; the `{type, content}` shape is ZCode-internal.) Embedded
 * resources are not advertised (embeddedContext: false), but one carrying text still joins the
 * text, as before; anything else not advertised is refused, not dropped.
 */
export function promptToSend(prompt) {
  if (!Array.isArray(prompt) || prompt.length === 0) {
    throw new RpcError(RPC.INVALID_PARAMS, 'session/prompt needs at least one content block');
  }
  const texts = [];
  const attachments = [];
  prompt.forEach((block, index) => {
    if (block?.type === 'text' && typeof block.text === 'string') return void texts.push(block.text);
    if (block?.type === 'resource' && typeof block.resource?.text === 'string') return void texts.push(block.resource.text);
    if (block?.type === 'image') return void attachments.push(imageAttachment(block, index));
    throw new RpcError(
      RPC.INVALID_PARAMS,
      `zcode-acp forwards text and image prompts; block ${index} has type ${JSON.stringify(block?.type)}`,
    );
  });
  return { text: texts.join('\n\n'), attachments };
}

function imageAttachment(block, index) {
  if (!nonEmpty(block.data) || !isBase64(block.data)) {
    throw new RpcError(RPC.INVALID_PARAMS, `image block ${index} needs standard padded base64 data`);
  }
  if (!nonEmpty(block.mimeType) || !IMAGE_MIME.test(block.mimeType)) {
    throw new RpcError(RPC.INVALID_PARAMS, `image block ${index} has mimeType ${JSON.stringify(block.mimeType)}, not an image type`);
  }
  const filename = nonEmpty(block.uri) ? basenameOf(block.uri) : undefined;
  return { kind: 'image', mimeType: block.mimeType, dataBase64: block.data, ...(filename ? { filename } : {}) };
}

function basenameOf(uri) {
  let path = uri;
  try {
    path = decodeURIComponent(new URL(uri).pathname);
  } catch {}
  const name = path.split(/[\\/]/).pop();
  return nonEmpty(name) ? name : undefined;
}

/**
 * ZCode connects a session's MCP servers in the background and does not tell the model
 * about the ones still pending, so the first model request of a fresh or resumed session
 * usually lacks their tools. WaitForMcpServers exists for this, but the model has to know
 * what to wait for.
 */
export function mcpConnectingHint(serverNames) {
  const names = (serverNames ?? []).filter(nonEmpty);
  if (names.length === 0) return '';
  return (
    `\n\n[zcode-acp] MCP servers for this session may still be connecting: ${names.join(', ')}. ` +
    'If you need their tools and they are not in your tool list yet, call WaitForMcpServers first.'
  );
}

// ─── Permissions ──────────────────────────────────────────────────────────────

/**
 * ZCode offers allow_once / allow_session / allow_always (optionId allow_project, which
 * stores a project rule in ZCode's database) / deny. The Host only understands the four
 * ACP kinds and its automatic mode prefers allow_always, so project rules are withheld by
 * default: once stored, ZCode would stop asking even after the member switches to
 * "ask the user".
 */
export function mapPermissionOptions(options, { allowProjectRules = false } = {}) {
  const offered = [];
  for (const option of Array.isArray(options) ? options : []) {
    if (!isRecord(option) || !nonEmpty(option.optionId) || !isRecord(option.response)) continue;
    let kind;
    if (option.kind === 'allow_once') kind = 'allow_once';
    else if (option.kind === 'allow_session') kind = 'allow_always';
    else if (option.kind === 'allow_always' && allowProjectRules) kind = 'allow_always';
    else if (option.kind === 'deny') kind = 'reject_once';
    if (!kind) continue;
    offered.push({ acp: { optionId: option.optionId, kind, name: nonEmpty(option.name) ? option.name : option.optionId }, zcode: option });
  }
  // The Host's automatic mode takes the first allow_always: prefer the session-scoped one.
  const rank = (entry) => (entry.zcode.kind === 'allow_session' ? 0 : entry.zcode.kind === 'allow_always' ? 1 : 2);
  return offered.sort((left, right) => rank(left) - rank(right));
}

/** Answer for ZCode when the Host refuses, cancels or fails: the request's own deny response. */
export function denyResponse(options, reason = 'Cancelled by the ACP client') {
  const deny = (Array.isArray(options) ? options : []).find((option) => option?.kind === 'deny' && isRecord(option.response));
  return deny ? deny.response : { decision: 'deny', reason };
}

// ─── Tools ────────────────────────────────────────────────────────────────────

export function isMcpToolName(name) {
  return typeof name === 'string' && name.startsWith('mcp__');
}

const TOOL_KINDS = {
  Read: 'read',
  Write: 'edit',
  Edit: 'edit',
  MultiEdit: 'edit',
  NotebookEdit: 'edit',
  Bash: 'execute',
  WebFetch: 'fetch',
  WebSearch: 'fetch',
  Grep: 'search',
  Glob: 'search',
  TodoWrite: 'think',
  TodoRead: 'think',
};

export function toolKind(name) {
  return TOOL_KINDS[name] ?? 'other';
}

/** Short human title for permission cards: tool name plus its main argument. */
export function toolTitle(name, input) {
  const label = nonEmpty(name) ? name : 'tool';
  if (!isRecord(input)) return label;
  const subject = ['file_path', 'path', 'command', 'url', 'pattern', 'query']
    .map((key) => input[key])
    .find(nonEmpty);
  if (!subject) return label;
  const oneLine = subject.replace(/\s+/g, ' ').trim();
  return `${label}: ${oneLine.length > 120 ? `${oneLine.slice(0, 117)}...` : oneLine}`;
}

export function toolResultText(value) {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return '';
  if (Array.isArray(value)) return value.map(toolResultText).filter(Boolean).join('\n');
  if (isRecord(value) && typeof value.text === 'string') return value.text;
  return JSON.stringify(value);
}

// ─── Turn outcome ─────────────────────────────────────────────────────────────

/** turn.completed resultType -> ACP stopReason; undefined means the turn failed. */
export function stopReasonFor(resultType) {
  switch (resultType) {
    case 'success':
      return 'end_turn';
    case 'cancelled':
      return 'cancelled';
    case 'error_max_turns':
    case 'error_max_tool_calls':
    case 'error_max_budget':
      return 'max_turn_requests';
    default:
      return undefined;
  }
}

/** Remove stacks and local paths that ZCode attaches to errors before they reach the Host. */
export function sanitizeErrorData(value, depth = 0) {
  if (depth > 4 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => sanitizeErrorData(item, depth + 1));
  const clean = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === 'stack' || key === 'underlyingErrorMessage') continue;
    clean[key] = sanitizeErrorData(item, depth + 1);
  }
  return clean;
}

export function turnFailedError(failure) {
  const error = isRecord(failure?.error) ? failure.error : {};
  const code = nonEmpty(error.code) ? error.code : nonEmpty(error.type) ? error.type : 'TURN_FAILED';
  const message = nonEmpty(error.message) ? error.message : 'ZCode turn failed';
  return new RpcError(RPC.INTERNAL, `ZCode ${code}: ${message}`, {
    zcode: sanitizeErrorData({
      type: error.type,
      code: error.code,
      detail: error.detail,
      turnPhase: failure?.turnPhase,
      retryable: error.attribution?.retryable,
    }),
  });
}

/** Context usage from a ZCode model-request summary (session.updated with usage + contextWindow). */
export function usageFromModelSummary(payload) {
  const usage = payload?.usage;
  const size = payload?.contextWindow;
  if (!isRecord(usage) || typeof size !== 'number' || !Number.isFinite(size)) return undefined;
  const parts = [usage.inputTokens, usage.cacheReadTokens, usage.cacheWriteTokens].filter(
    (part) => typeof part === 'number' && Number.isFinite(part),
  );
  if (parts.length === 0) return undefined;
  return { used: parts.reduce((sum, part) => sum + part, 0), size };
}
