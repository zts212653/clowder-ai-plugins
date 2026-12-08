const readonlyFeatures = [
  'shell_tool',
  'unified_exec',
  'shell_snapshot',
  'apply_patch_freeform',
  'apps',
  'plugins',
  'remote_plugin',
  'memories',
  'external_agent_memory_import',
  'skill_search',
  'skill_mcp_dependency_install',
  'browser_use',
  'browser_use_external',
  'computer_use',
  'image_generation',
  'in_app_browser',
  'in_app_local_automation',
  'goals',
  'tool_suggest',
  'view_image',
];

const restricted = {
  sandbox_mode: 'read-only',
  approval_policy: 'never',
  forced_login_method: 'chatgpt',
  cli_auth_credentials_store: 'file',
  web_search: 'disabled',
  project_doc_max_bytes: 0,
  'skills.include_instructions': false,
  'orchestrator.skills.enabled': false,
  'orchestrator.mcp.enabled': false,
};

function toml(value) {
  if (typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(toml).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.entries(value).map(([key, entry]) => `${JSON.stringify(key)}=${toml(entry)}`).join(',')}}`;
  throw new Error('codex_mcp_config_value_unsupported');
}

const assignments = (configuration) =>
  Object.entries(configuration).flatMap(([name, value]) => ['--config', `${name}=${toml(value)}`]);

export function applyLaunchRecipe(args, recipe) {
  if (!recipe) return args;
  const disable = readonlyFeatures.flatMap((feature) => ['--disable', feature]);
  if (recipe.kind === 'live') {
    return [
      ...args,
      ...disable,
      '--enable', 'code_mode_host',
      '--enable', 'multi_agent',
      '--enable', 'realtime_conversation',
      ...recipe.hooks,
      ...assignments({
        ...recipe.settings,
        ...restricted,
      }),
    ];
  }
  const curation = recipe.mode === 'summarize' || recipe.mode === 'recall';
  const usesDefaultProvider = curation || recipe.mode === 'panel';
  return [
    ...args,
    ...recipe.hooks,
    ...disable,
    '--disable', 'hooks',
    '--disable', 'multi_agent',
    curation ? '--disable' : '--enable', 'code_mode_host',
    ...assignments({
      ...restricted,
      ...recipe.settings,
      ...(usesDefaultProvider ? {} : { model_context_window: 30_000 }),
      check_for_update_on_startup: false,
      mcp_servers: recipe.disabledServers,
      'agents.enabled': false,
      'features.multi_agent_v2': { enabled: false, disable_native_tools: true },
      'features.enable_request_compression': false,
    }),
  ];
}
