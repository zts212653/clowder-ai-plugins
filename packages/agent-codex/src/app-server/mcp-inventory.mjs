import { createHash } from 'node:crypto';

const ambientNames = ['codex_app', 'codex_apps', 'cua_repl', 'magpie-artifacts', 'node_repl', 'magpie-memory'];
const nodeReplToolNames = ['js', 'js_add_node_module_dir', 'js_reset', 'turn_ended'];

/** App Server's native discovery does not itself authorize any ambient tool. */
export function projectNativeMcp(value) {
  if (!record(value)) return;
  const { legacy, definitions } = value;
  if (typeof legacy !== 'boolean' || !Array.isArray(definitions) || definitions.some(
    (definition) =>
      !record(definition) ||
      !ambientNames.includes(definition.name) ||
      (definition.name === 'node_repl' && definition.verifiedDesktopNodeRepl !== true) ||
      (definition.name.startsWith('magpie-') && definition.commandAndArgsOnly !== true),
  )) return;
  return {
    inventory: legacy ? [{ name: 'node_repl', toolNames: nodeReplToolNames }] : [],
    disabled: ambientNames.filter((name) => !legacy || name !== 'node_repl'),
  };
}

const emptyInventoryDigest = createHash('sha256').update('[]').digest('hex');

const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const toolName = (value) => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);

/** Host-side launch policy includes identifiers and approval modes only. */
export function parseMcpPolicy(value) {
  if (!Array.isArray(value) || value.length > 100) return null;
  const servers = new Map();
  for (const entry of value) {
    if (!record(entry) || Object.keys(entry).some(key => !['name', 'approvalMode', 'toolNames', 'toolInventorySha256', 'optionalEmpty', 'allowStartingCached', 'scopedGateway'].includes(key)) ||
        (entry.optionalEmpty !== undefined && (entry.optionalEmpty !== true || entry.toolInventorySha256 !== emptyInventoryDigest)) ||
        (entry.allowStartingCached !== undefined &&
          (entry.allowStartingCached !== true || typeof entry.toolInventorySha256 !== 'string')) ||
        !toolName(entry.name) || servers.has(entry.name) ||
        (entry.approvalMode !== undefined && !['approve', 'prompt', 'auto'].includes(entry.approvalMode)) ||
        (entry.scopedGateway !== undefined
          ? entry.scopedGateway !== true || entry.toolNames !== undefined || entry.toolInventorySha256 !== undefined
          : entry.toolInventorySha256 !== undefined
            ? entry.toolNames !== undefined || typeof entry.toolInventorySha256 !== 'string' ||
              !/^[a-f0-9]{64}$/u.test(entry.toolInventorySha256)
            : !Array.isArray(entry.toolNames) || !entry.toolNames.every(toolName) ||
              new Set(entry.toolNames).size !== entry.toolNames.length)) return null;
    servers.set(entry.name, {
      approvalMode: entry.approvalMode,
      optionalEmpty: entry.optionalEmpty === true,
      allowStartingCached: entry.allowStartingCached === true,
      ...(entry.scopedGateway
        ? { scopedGateway: true }
        : entry.toolInventorySha256
          ? { digest: entry.toolInventorySha256 }
          : { toolNames: new Set(entry.toolNames) }),
    });
  }
  return servers;
}

export function matchesMcpConfiguration(config, policy) {
  if (!record(config)) return false;
  const entries = Object.entries(config);
  if (!policy) return entries.length === 0;
  const enabled = entries.filter(([, server]) => server?.enabled !== false);
  return enabled.length === policy.size && enabled.every(([name, server]) =>
    record(server) && policy.has(name) && (server.default_tools_approval_mode ?? undefined) === policy.get(name).approvalMode);
}

/** Require positive, exact inventory proof on this thread before any model turn. */
export function matchesMcpInventory(payload, policy) {
  if (!record(payload) || !Array.isArray(payload.data) ||
      (payload.nextCursor !== undefined && payload.nextCursor !== null)) return false;
  const enabled = payload.data.filter(server => server?.runtimeStatus !== 'disabled');
  const seen = new Map();
  for (const server of enabled) {
    const expected = policy.get(server?.name);
    if (!expected || seen.has(server.name) ||
        (server.runtimeStatus !== 'connected' && !(expected.digest &&
          (server.runtimeStatus === null || (expected.allowStartingCached && server.runtimeStatus === 'starting')))) ||
        server.toolsError != null || !record(server.tools)) return false;
    const tools = Object.keys(server.tools);
    if (expected.scopedGateway) {
      if (!tools.every(toolName)) return false;
      seen.set(server.name, new Set(tools));
    } else if (expected.digest) {
      if (!tools.every(toolName) || createHash('sha256').update(JSON.stringify(tools.sort())).digest('hex') !== expected.digest)
        return false;
      seen.set(server.name, new Set(tools));
    } else {
      if (tools.length !== expected.toolNames.size || !tools.every(tool => expected.toolNames.has(tool))) return false;
      seen.set(server.name, expected.toolNames);
    }
  }
  return [...policy].every(([name, expected]) => seen.has(name) || expected.optionalEmpty) && seen;
}

