import { projectOrdinaryMcp } from './ordinary-mcp.mjs';
import { readonlyFeatures } from '../readonly-features.mjs';
import { buildCodexNativeEffectGuardArgs } from './native-effect-guard.mjs';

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

const defaultAccount = {
  model_provider: 'openai',
  forced_login_method: 'chatgpt',
  cli_auth_credentials_store: 'file',
  chatgpt_base_url: 'https://chatgpt.com/backend-api/',
};

const boundedWatcherProvider = {
  name: 'OpenAI',
  wire_api: 'responses',
  requires_openai_auth: true,
  supports_websockets: false,
};

export function boundedWatcherAccount() {
  return {
    config: {
      model_provider: 'openai_https',
      model_providers: {
        openai_https: { ...boundedWatcherProvider, base_url: defaultAccount.chatgpt_base_url + 'codex' },
      },
    },
    account: { type: 'chatgpt' },
  };
}

function disabledServers(inheritedServers) {
  return Object.fromEntries(inheritedServers.map((name) => [name, { enabled: false }]));
}

function toml(value) {
  if (typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(toml).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.entries(value).map(([key, entry]) => `${JSON.stringify(key)}=${toml(entry)}`).join(',')}}`;
  throw new Error('codex_mcp_config_value_unsupported');
}

const assignments = (configuration) =>
  Object.entries(configuration).flatMap(([name, value]) => ['--config', `${name}=${toml(value)}`]);

const managedOAuthArgs = (settings) => assignments({
  ...settings,
  approval_policy: 'never',
  sandbox_mode: 'read-only',
  web_search: 'disabled',
  check_for_update_on_startup: false,
  mcp_servers: {},
  'features.shell_tool': false,
  'features.unified_exec': false,
  'features.hooks': false,
  'features.plugins': false,
  'features.apps': false,
});

export function applyLaunchRecipe(args, recipe, env = {}) {
  if (!recipe || recipe.kind === 'control') return args;
  if (recipe.kind === 'gateway') return ['app-server'];
  if (recipe.kind === 'managedOAuth') return [...args, ...managedOAuthArgs(recipe.settings)];
  const hooks = buildCodexNativeEffectGuardArgs(recipe.effectScripts);
  if (recipe.kind === 'ordinary') {
    return [
      'app-server', '--stdio',
      ...args,
      '--config', 'apps._default.default_tools_approval_mode="writes"',
      ...(recipe.projectOnly
        ? ['--disable', 'apps', '--disable', 'plugins', '--disable', 'remote_plugin']
        : ['--config', 'features.plugins=false']),
      ...hooks,
      ...assignments({
        ...recipe.settings,
        ...defaultAccount,
        ...(recipe.memberMcp && projectOrdinaryMcp(recipe.memberMcp, env)),
      }),
    ];
  }
  const disable = readonlyFeatures.flatMap((feature) => ['--disable', feature]);
  if (recipe.kind === 'live') {
    const { mcp_servers: active = {}, ...settings } = recipe.configured;
    if (recipe.inheritedServers.some((name) => Object.hasOwn(active, name)))
      throw new Error('Live cannot share an inherited MCP server name');
    return [
      ...args,
      ...disable,
      '--enable', 'code_mode_host',
      '--enable', 'multi_agent',
      '--enable', 'realtime_conversation',
      ...hooks,
      ...assignments({
        ...settings,
        ...defaultAccount,
        ...restricted,
        mcp_servers: { ...disabledServers(recipe.inheritedServers), ...active },
      }),
    ];
  }
  const curation = recipe.mode === 'summarize' || recipe.mode === 'recall';
  const usesDefaultProvider = curation || recipe.mode === 'watcher_panel' || recipe.mode === 'panel';
  const account = usesDefaultProvider ? defaultAccount : {
    ...defaultAccount,
    model_provider: 'openai_https',
    model_providers: {
      openai_https: boundedWatcherProvider,
    },
  };
  return [
    ...args,
    ...(recipe.initialAccount ? managedOAuthArgs(recipe.initialAccount) : []),
    ...hooks,
    ...disable,
    '--disable', 'hooks',
    '--disable', 'multi_agent',
    curation ? '--disable' : '--enable', 'code_mode_host',
    ...assignments({
      ...restricted,
      ...account,
      ...(curation || recipe.mode === 'panel' ? {} : { model_context_window: 30_000 }),
      check_for_update_on_startup: false,
      mcp_servers: disabledServers(recipe.inheritedServers ?? []),
      'agents.enabled': false,
      'features.multi_agent_v2': { enabled: false, disable_native_tools: true },
      'features.enable_request_compression': false,
    }),
  ];
}
