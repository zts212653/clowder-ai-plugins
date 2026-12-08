import { posix, win32 } from 'node:path';

const proofPattern = /^[0-9a-f]{64}$/;
const launchKeys = new Set(['profileProof', 'permissionMode', 'mcpEnabled', 'mcpConfigPath', 'mcpServerNames', 'settingsPath']);
const absoluteFile = value => typeof value === 'string'
  && ((process.platform !== 'win32' && posix.isAbsolute(value)) || (/^[A-Za-z]:[\\/]/.test(value) && win32.isAbsolute(value)))
  && !/[\x00-\x1f]/.test(value);

// The Host creates and owns these files. The adapter passes references to the
// pinned CLI, and does not read config, profile paths, or credentials.
export function readNativeProfileLaunch(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !launchKeys.has(key))
    || typeof value.profileProof !== 'string' || !proofPattern.test(value.profileProof)
    || !['bypassPermissions', 'plan'].includes(value.permissionMode)
    || typeof value.mcpEnabled !== 'boolean'
    || (value.settingsPath !== undefined && !absoluteFile(value.settingsPath))
    || (value.mcpEnabled ? !absoluteFile(value.mcpConfigPath) : value.mcpConfigPath !== undefined)
    || !Array.isArray(value.mcpServerNames) || value.mcpServerNames.length > 32
    || value.mcpServerNames.some(name => typeof name !== 'string' || !/^[^\x00-\x20\x7f]{1,128}$/.test(name))
    || new Set(value.mcpServerNames).size !== value.mcpServerNames.length
    || value.mcpEnabled !== (value.mcpServerNames.length > 0)
    || (value.permissionMode === 'plan' && value.mcpEnabled))
    return;
  return { ...value, mcpServerNames: [...value.mcpServerNames] };
}

export function nativeProfileSdkOptions(launch) {
  const readOnly = launch.permissionMode === 'plan';
  return {
    permissionMode: launch.permissionMode,
    ...(readOnly ? { tools: [] } : { allowDangerouslySkipPermissions: true }),
    mcpServers: {},
    strictMcpConfig: true,
    settingSources: readOnly ? [] : ['user', 'project', 'local'],
    includePartialMessages: true,
    ...(launch.settingsPath ? { settings: launch.settingsPath } : {}),
    ...(!readOnly ? { extraArgs: { chrome: null, ...(launch.mcpEnabled ? { 'mcp-config': launch.mcpConfigPath } : {}) } } : {}),
  };
}

// Tool arguments and results may contain provider or MCP server data. The
// coordinator receives identity and completion metadata across the worker boundary.
export function readNativeProfileToolEvents(event) {
  if (event.parent_tool_use_id || !Array.isArray(event.message?.content)) return [];
  if (event.type === 'assistant')
    return event.message.content.flatMap(block => block?.type === 'tool_use'
      && typeof block.id === 'string' && block.id.length > 0 && block.id.length <= 512
      && typeof block.name === 'string' && block.name.length > 0 && block.name.length <= 512
      ? [{ type: 'tool_call', callId: block.id, name: block.name }]
      : []);
  if (event.type === 'user')
    return event.message.content.flatMap(block => block?.type === 'tool_result'
      && typeof block.tool_use_id === 'string' && block.tool_use_id.length > 0 && block.tool_use_id.length <= 512
      ? [{ type: 'tool_result', callId: block.tool_use_id,
          status: block.is_error === true ? 'error' : (block.is_error === false || block.is_error === undefined) ? 'ok' : 'unknown' }]
      : []);
  return [];
}

export function nativeProfileInitError(launch, event) {
  if (launch.permissionMode !== event.permissionMode) return 'claude_sdk_native_permission_mismatch';
  if (event.apiKeySource !== 'none') return 'claude_sdk_native_auth_scope_mismatch';
  if (launch.mcpEnabled && (!Array.isArray(event.mcp_servers)
    || !launch.mcpServerNames.every(name => event.mcp_servers.some(server => server?.name === name && server.status === 'connected'))))
    return 'claude_sdk_native_mcp_unavailable';
}
