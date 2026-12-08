import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const present = (value) => typeof value === 'string' && Boolean(value.trim());
const text = (value) => typeof value === 'string' && value.trim().length <= 256 ? value.trim() || undefined : undefined;

async function readSettings(home, signal) {
  try {
    return JSON.parse(await readFile(join(home, 'settings.json'), { encoding: 'utf8', signal }));
  } catch {
    signal?.throwIfAborted();
  }
}

const nativeEnvKeys = [
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'CLAUDE_CODE_EFFORT_LEVEL',
];

export async function claudeNativeLaunch(preferences, signal) {
  if (preferences?.source !== 'native_tool') return;
  const env = process.env;
  const settings = await readSettings(env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), '.claude'), signal);
  const inherited = Object.fromEntries(nativeEnvKeys.flatMap((key) => {
    const value = [env[key], settings?.env?.[key]].find(present);
    return value === undefined ? [] : [[key, value]];
  }));
  if (Object.keys(inherited).length) return { env: inherited };
}

async function readConfiguration(signal, inspectLogin = false) {
  const env = process.env;
  const defaultHome = join(homedir(), '.claude');
  const home = env.CLAUDE_CONFIG_DIR?.trim() || defaultHome;
  const settings = await readSettings(home, signal);

  const configuredValue = (key) => text(env[key]) ?? text(settings?.env?.[key]);
  const hasCredential = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'].some((key) =>
    [env[key], settings?.env?.[key]].some(present),
  );
  const custom = hasCredential || Boolean(configuredValue('ANTHROPIC_BASE_URL'));
  let hasOAuth = false;
  if (inspectLogin && !custom) {
    hasOAuth = present(settings?.env?.CLAUDE_CODE_OAUTH_TOKEN);
    if (!hasOAuth) {
      const credentialsHome = env.CLAUDE_SECURESTORAGE_CONFIG_DIR === undefined
        ? home : env.CLAUDE_SECURESTORAGE_CONFIG_DIR.trim() || defaultHome;
      try {
        const raw = await readFile(join(credentialsHome, '.credentials.json'), { encoding: 'utf8', signal });
        const oauth = JSON.parse(raw)?.claudeAiOauth;
        hasOAuth = present(oauth?.accessToken) && present(oauth?.refreshToken);
      } catch {
        signal?.throwIfAborted();
      }
    }
  }
  const configuredModel = configuredValue('ANTHROPIC_MODEL') ?? text(settings?.model);
  const configuredEffort = configuredValue('CLAUDE_CODE_EFFORT_LEVEL')
    ?? text(settings?.modelSettings?.[configuredModel]?.effortLevel) ?? text(settings?.effortLevel);
  return {
    ready: hasCredential || hasOAuth, custom,
    ...(configuredModel && { configuredModel }),
    ...(configuredEffort && { configuredEffort }),
  };
}

/** Read the user's native settings only. Discovery gets model metadata and configuration evidence. */
export async function detectClaudeNative(context, { requiresExplicitModel } = {}) {
  const state = await context?.nativeRuntime?.inspect?.(context.signal);
  if (!state || (state.status !== 'ready' && state.status !== 'login-required')) return state;
  const { ready, custom, ...defaults } = await readConfiguration(context.signal, true);
  const requiresSetup = requiresExplicitModel && (!ready || custom);
  const { reason, ...observed } = state;
  return {
    ...observed,
    ...defaults,
    status: ready && !requiresSetup ? 'ready' : 'login-required',
    ...(!ready && reason && { reason }),
    ...(custom && { configurationMode: 'custom' }),
    ...(ready && !custom && { configurationMode: 'native' }),
    ...(requiresExplicitModel && { requiresExplicitModel }),
    ...(requiresSetup && { requiresSetup: true }),
  };
}

export async function claudeNativeOptions(input, context) {
  if (input?.account) return { models: [] };
  const { ready, custom, ...defaults } = await readConfiguration(context?.signal);
  const model = defaults.configuredModel;
  return {
    models: model ? [{ value: model, label: model.slice(0, 120) }] : [],
    ...defaults,
  };
}
