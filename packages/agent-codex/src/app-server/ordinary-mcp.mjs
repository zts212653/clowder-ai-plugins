/** Carry shared HTTP credentials through native config by reference, with no shell inheritance. */
export function projectOrdinaryMcp({ servers, shellExclusions, disabledNative, legacy }, environment) {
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
    mcp_servers: { ...mcpServers, ...disabledNative, ...(legacy ? { node_repl: legacy } : {}) },
    shell_environment_policy: { exclude: [...shellExclusions, ...Object.keys(env)] },
  };
}
