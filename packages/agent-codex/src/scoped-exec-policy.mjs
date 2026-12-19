import { readonlyFeatures } from './readonly-features.mjs';

export function applyScopedExecPolicy(args, config) {
  args.push('--ignore-user-config', '--ignore-rules', '--strict-config', '--ephemeral');
  config('project_doc_max_bytes', 0);
  config('skills.include_instructions', false);
  config('orchestrator.skills.enabled', false);
  config('orchestrator.mcp.enabled', false);
  config('default_permissions', 'plugin_native_public');
  config('permissions.plugin_native_public.filesystem', {
    ':root': 'deny', ':minimal': 'read', ':tmpdir': 'deny', ':slash_tmp': 'deny',
  });
  config('permissions.plugin_native_public.network', { enabled: false });
  config('approval_policy', 'never');
  config('web_search', 'disabled');
  config('apps._default.enabled', false);
  for (const feature of [...readonlyFeatures, 'multi_agent', 'hooks']) config('features.' + feature, false);
  config('features.default_mode_request_user_input', false);
  config('tools.experimental_request_user_input.enabled', false);
  config('features.code_mode_host', true);
  config('agents.enabled', false);
  config('features.multi_agent_v2', { enabled: false, disable_native_tools: true });
  config('features.skip_host_skill_discovery', true);
}
