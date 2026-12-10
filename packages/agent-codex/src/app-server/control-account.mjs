import { realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { record } from './capability-ingestion.mjs';

function conflict(key) {
  throw new Error(`codex_native_account_configuration_conflict:${key}`);
}

function requiredRecord(value) {
  const result = record(value);
  if (!result) throw new Error('codex_native_account_configuration_unavailable');
  return result;
}

const providerFields = {
  name: 'OpenAI',
  wire_api: 'responses',
  requires_openai_auth: true,
  supports_websockets: false,
};
function checkProvider(provider) {
  for (const [key, value] of Object.entries(provider)) {
    if (providerFields[key] !== value && value !== null && !(key === 'supports_standalone_web_search' && value === false))
      conflict(`model_providers.openai_https.${key}`);
  }
  if (Object.entries(providerFields).some(([key, value]) => provider[key] !== value))
    conflict('model_providers.openai_https');
}

async function canonical(path) {
  try {
    return await realpath(path);
  } catch (error) {
    const parent = dirname(path);
    if (error.code !== 'ENOENT' || parent === path) conflict('sqlite_home');
    return join(await canonical(parent), basename(path));
  }
}

export async function verifyControlAccount(request, { account, readCurrentPrincipal }) {
  const config = requiredRecord(requiredRecord(await request('config/read', { cwd: account.cwd, includeLayers: false })).config);
  const constraints = requiredRecord(await request('configRequirements/read', {}));
  const requirements = constraints.requirements === null ? {} : requiredRecord(constraints.requirements);
  if (account.credentialSlot) await request('clowder/account/activate', {});
  const observed = requiredRecord(await request('account/read', { refreshToken: false }));
  const native = record(observed.account);
  if (account.credentialSlot && native?.type !== 'apiKey') conflict('auth_mode');
  if (readCurrentPrincipal) {
    const current = await readCurrentPrincipal();
    if (native?.type !== 'chatgpt' || (native.email && native.email !== current.email)) conflict('account_identity');
  }
  const effective = { ...config };
  for (const field of ['model_provider', 'chatgpt_base_url', 'sqlite_home', 'cli_auth_credentials_store']) {
    if (requirements[field] != null) effective[field] = requirements[field];
  }
  let directory = effective.sqlite_home;
  if (typeof requirements.sqlite_home === 'string' && requirements.sqlite_home.startsWith('file:')) {
    try { directory = fileURLToPath(requirements.sqlite_home); }
    catch { conflict('sqlite_home'); }
  }
  if (account.mode === 'oauth') {
    if (effective.forced_login_method === 'api') conflict('forced_login_method');
    for (const field of ['openai_base_url', 'chatgpt_base_url', 'experimental_realtime_webrtc_call_base_url', 'experimental_realtime_ws_base_url']) {
      const value = effective[field];
      if (value != null && value !== '' && !(field === 'chatgpt_base_url' && value === 'https://chatgpt.com/backend-api/'))
        conflict(field);
    }
    const provider = effective.model_provider ?? 'openai';
    if (provider !== 'openai' && provider !== 'openai_https') conflict('model_provider');
    if (provider === 'openai_https') checkProvider(record(record(effective.model_providers)?.openai_https) ?? {});
    if (Array.isArray(requirements.allowed_login_methods) && !requirements.allowed_login_methods.includes('chatgpt'))
      conflict('allowed_login_methods');
    const definition = record(requirements.model_providers)?.[provider];
    if (definition !== undefined) {
      if (!record(definition)) conflict('managed_provider_definition');
      checkProvider(definition);
    }
    if (native?.type !== 'chatgpt') conflict('auth_mode');
    if (account.principalScopeId && effective.cli_auth_credentials_store !== 'file') conflict('cli_auth_credentials_store');
    if (account.principalScopeId && effective.forced_chatgpt_workspace_id !== account.principalScopeId)
      conflict('account_identity');
  }
  if (directory != null && (typeof directory !== 'string' || !isAbsolute(directory) || (await canonical(directory)) !== account.stateDirectory))
    conflict('sqlite_home');
}
