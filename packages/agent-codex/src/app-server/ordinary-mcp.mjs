import { randomUUID } from 'node:crypto';
import { projectNativeMcp } from './mcp-inventory.mjs';

const legacyEnvironment = [
  'BROWSER_USE_AVAILABLE_BACKENDS',
  'BROWSER_USE_CODEX_APP_BUILD_FLAVOR',
  'BROWSER_USE_CODEX_APP_VERSION',
  'BROWSER_USE_TINYSKY_ENABLED',
  'CODEX_CLI_PATH',
  'CODEX_HOME',
  'NODE_REPL_INSTRUCTIONS_USE_CASE_BROWSER',
  'NODE_REPL_INSTRUCTIONS_USE_CASE_CHROME',
  'NODE_REPL_INSTRUCTIONS_USE_CASE_COMPUTER_USE',
  'NODE_REPL_NATIVE_PIPE_CONNECT_TIMEOUT_MS',
  'NODE_REPL_NODE_MODULE_DIRS',
  'NODE_REPL_NODE_PATH',
  'NODE_REPL_TRUSTED_CODE_PATHS',
  'NODE_REPL_TRUSTED_SERVICES',
  'NODE_REPL_UNTRUSTED_ENV_ALLOWLIST',
  'SKY_CUA_NATIVE_PIPE',
  'SKY_CUA_NATIVE_PIPE_DIRECTORY',
];

function projectLegacyNodeRepl({ command, cwd, helper, slots }, environment) {
  if (typeof helper !== 'string' || !slots || Object.keys(slots).length !== legacyEnvironment.length || legacyEnvironment.some((name) =>
    !/^CLOWDER_NATIVE_MCP_SLOT_[0-9]+$/.test(slots[name] ?? '') || typeof environment[slots[name]] !== 'string',
  )) throw new Error('codex_legacy_node_repl_configuration_unavailable');
  const prefix = 'CLOWDER_CODEX_V2_NODE_REPL_' + randomUUID().replaceAll('-', '') + '_';
  const aliases = legacyEnvironment.map((name) => {
    const slot = slots[name];
    const alias = prefix + name;
    environment[alias] = environment[slot];
    delete environment[slot];
    return alias;
  });
  return {
    command: process.execPath,
    args: [helper, command, prefix],
    cwd,
    enabled: true,
    env_vars: aliases,
  };
}

/** Carry shared HTTP credentials through native config by reference, with no shell inheritance. */
export function projectOrdinaryMcp({ servers, shellExclusions, nativeMcp, legacy }, environment) {
  const configured = nativeMcp === undefined ? undefined : projectNativeMcp(nativeMcp);
  if ((nativeMcp !== undefined && !configured) || Boolean(legacy) !== Boolean(nativeMcp?.legacy))
    throw new Error('codex_native_mcp_inventory_unavailable');
  const disabledNative = Object.fromEntries((configured?.disabled ?? []).map((name) =>
    [name, { command: 'echo', args: ['disabled'], enabled: false }]));
  const legacyServer = legacy && projectLegacyNodeRepl(legacy, environment);
  const env = {};
  const mcpServers = Object.fromEntries(
    Object.entries(servers).map(([name, server]) => {
      if (server.enabled === false) return [name, { command: 'echo', args: ['disabled-shim'], enabled: false }];
      const { headers, type, ...config } = server;
      if (
        type !== 'http' || typeof config.url !== 'string' ||
        config.command !== undefined ||
        config.env !== undefined ||
        config.env_http_headers !== undefined
      )
        throw new Error('codex_v2_mcp_transport_unavailable');
      if (headers === undefined) return [name, config];
      if (!headers || typeof headers !== 'object' || Array.isArray(headers))
        throw new Error('codex_v2_mcp_invalid_header');
      const references = Object.fromEntries(
        Object.entries(headers).map(([header, value]) => {
          if (typeof value !== 'string') throw new Error('codex_v2_mcp_invalid_header');
          const ref = `CLOWDER_CODEX_V2_MCP_HEADER_${Object.keys(env).length}`;
          env[ref] = value;
          return [header, ref];
        }),
      );
      return [name, { ...config, env_http_headers: references }];
    }),
  );
  Object.assign(environment, env);
  return {
    mcp_servers: { ...mcpServers, ...disabledNative, ...(legacyServer ? { node_repl: legacyServer } : {}) },
    shell_environment_policy: { exclude: [...shellExclusions, ...Object.keys(env), ...(legacyServer?.env_vars ?? [])] },
  };
}
