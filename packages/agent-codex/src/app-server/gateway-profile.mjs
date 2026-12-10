export function stageGatewayProfile({ workspace, endpoint, direct, imported }, context) {
  const provider = imported ? 'custom' : 'clowder_gateway';
  const text = [
    `model_provider = "${provider}"`,
    'approval_policy = "never"',
    'sandbox_mode = "read-only"',
    'web_search = "disabled"',
    'check_for_update_on_startup = false',
    'mcp_servers = {}',
    '[features]',
    'shell_tool = false',
    'unified_exec = false',
    'hooks = false',
    'plugins = false',
    'apps = false',
    ...(direct ? ['respect_system_proxy = false'] : []),
    `[projects.${JSON.stringify(workspace)}]`,
    'trust_level = "untrusted"',
    `[model_providers.${provider}]`,
    'name = "Clowder custom gateway"',
    `base_url = ${JSON.stringify(endpoint)}`,
    'wire_api = "responses"',
    'env_key = "CLOWDER_CODEX_V2_GATEWAY_KEY"',
    'requires_openai_auth = false',
    '',
  ].join('\n');
  return context.nativeRuntime.stageProfileFile({ resourceId: 'gateway-configuration', text }, context.signal);
}
