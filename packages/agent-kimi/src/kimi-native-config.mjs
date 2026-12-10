import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'smol-toml';

const oauthBase = 'https://api.kimi.com/coding/v1';
const k3Efforts = ['low', 'high', 'max'];

function privateFile(path, maxSize) {
  const entry = lstatSync(path);
  if (!entry.isFile() || entry.isSymbolicLink() || entry.size > maxSize || realpathSync(path) !== path)
    throw new Error('Kimi account file is outside its admitted profile');
  return readFileSync(path, 'utf8');
}

export function readManagedKimiOAuth(home, model) {
  const credentialDir = join(home, 'credentials');
  const rawToken = privateFile(join(credentialDir, 'kimi-code.json'), 262_144);
  const token = JSON.parse(rawToken);
  if (!token.access_token?.trim() && !token.refresh_token?.trim()) throw new Error('kimi_managed_oauth_login_required');
  const config = parse(privateFile(join(home, 'config.toml'), 2 * 1024 * 1024));
  const route = config.models?.[model];
  const provider = config.providers?.['kimi-code'];
  if (
    route?.provider !== 'kimi-code' || typeof route.model !== 'string' || !route.model.trim() ||
    provider?.type !== 'kimi' || provider.base_url?.replace(/\/+$/, '') !== oauthBase ||
    provider.oauth?.storage !== 'file' || !['oauth/kimi-code', 'kimi-code'].includes(provider.oauth?.key)
  ) throw new Error('kimi_managed_oauth_route_unavailable');
  return {
    credentialDir,
    credentialVersion: createHash('sha256').update(rawToken).digest('hex'),
    launchConfig: [
      '[models.' + JSON.stringify(model) + ']',
      'provider = "kimi-code"',
      'model = ' + JSON.stringify(route.model),
      'protocol = "openai"',
      'capabilities = ["tool_use", "dynamically_loaded_tools"]',
      ...(Number.isSafeInteger(route.max_context_size) && route.max_context_size > 0 ? ['max_context_size = ' + route.max_context_size] : []),
      ...(Number.isSafeInteger(route.max_output_size) && route.max_output_size > 0 ? ['max_output_size = ' + route.max_output_size] : []),
      '[providers.kimi-code]',
      'type = "kimi"',
      'base_url = "' + oauthBase + '"',
      '[providers.kimi-code.oauth]',
      'storage = "file"',
      'key = "oauth/kimi-code"',
      '',
    ].join('\n'),
  };
}

export function kimiNativeConfiguration(input) {
  const { nativeConfigurationHome: home, executionPreferences, reasoningEffortOverride } = input;
  const requested = executionPreferences?.model ?? input.model ?? '';
  const fallback = (model) => /^k3(?:-|$)/.test(model?.trim().toLowerCase().split('/').at(-1) ?? '') ? k3Efforts : undefined;
  if (input.accountMode !== 'native') {
    const options = fallback(requested);
    const effort = options?.includes(reasoningEffortOverride) ? reasoningEffortOverride : executionPreferences?.effort;
    return { model: requested, observedModel: requested, effort: options ? (options.includes(effort) ? effort : 'high') : undefined };
  }
  if (!home) throw new Error('Kimi native configuration unavailable');
  const config = parse(privateFile(join(home, 'config.toml'), 2 * 1024 * 1024));
  const model = requested && executionPreferences?.configurationSource !== 'native_tool' && !requested.includes('/')
    ? config.default_model ?? 'kimi-code/kimi-for-coding' : requested;
  const selected = model || config.default_model;
  const providerEfforts = config.models?.[selected]?.support_efforts;
  const thinking = config.thinking?.enabled ?? config.default_thinking;
  if (thinking === false) return { model, observedModel: selected };
  const efforts = providerEfforts ?? (config.models?.[selected] ? undefined : fallback(selected));
  const member = executionPreferences?.effortSource === 'platform_default' ? undefined : executionPreferences?.effort;
  const effort = efforts?.includes(reasoningEffortOverride) ? reasoningEffortOverride : member;
  if (effort && efforts?.length && !efforts.includes(effort)) throw new Error('kimi_effort_unsupported:' + effort);
  return { model, observedModel: selected, effort: efforts?.length ? effort : undefined };
}

export function kimiApiEnvironment(key, rawEndpoint, model) {
  if (!key || !rawEndpoint || !model) throw new Error('Kimi gateway account is unavailable');
  const endpoint = new URL(rawEndpoint);
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname);
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
      (endpoint.protocol !== 'https:' && !(endpoint.protocol === 'http:' && loopback)))
    throw new Error('Kimi gateway address is unavailable');
  if (endpoint.hostname === 'api.kimi.com' && /^\/coding\/?$/i.test(endpoint.pathname)) endpoint.pathname = '/coding/v1';
  const baseUrl = endpoint.href.replace(/\/$/, '');
  return {
    KIMI_MODEL_API_KEY: key, KIMI_API_KEY: key, KIMI_MODEL_BASE_URL: baseUrl, KIMI_BASE_URL: baseUrl,
    KIMI_MODEL_NAME: model, KIMI_MODEL_MAX_CONTEXT_SIZE: '262144',
    KIMI_MODEL_CAPABILITIES: 'tool_use,dynamically_loaded_tools',
    ...(loopback ? { NO_PROXY: '127.0.0.1,localhost' } : {}),
  };
}
