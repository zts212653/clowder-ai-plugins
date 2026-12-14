import { homedir } from 'node:os';
import { join } from 'node:path';
import { readNativeProfileText } from '../../acp-runtime-utils/src/native-profile-text.mjs';

const present = (value) => typeof value === 'string' && Boolean(value.trim());
const text = (value) => typeof value === 'string' && value.trim().length <= 256 ? value.trim() || undefined : undefined;

async function readSettings(home, signal) {
  try {
    return JSON.parse(await readNativeProfileText(join(home, 'settings.json'), signal) ?? '{}');
  } catch {
    signal?.throwIfAborted();
  }
}

async function readConfiguration(signal, inspectLogin = false, sdk = false) {
  const env = process.env;
  const defaultHome = join(homedir(), '.claude');
  const home = env.CLAUDE_CONFIG_DIR?.trim() || defaultHome;
  const settings = await readSettings(home, signal);

  const configuredValue = (key) => text(env[key]) ?? text(settings?.env?.[key]);
  const credentialKeys = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'];
  const hasCredential = credentialKeys.some((key) =>
    [env[key], settings?.env?.[key]].some(present),
  );
  const custom = hasCredential || Boolean(configuredValue('ANTHROPIC_BASE_URL'));
  let hasOAuth = false;
  if (inspectLogin && (!custom || sdk)) {
    hasOAuth = present(settings?.env?.CLAUDE_CODE_OAUTH_TOKEN);
    if (!hasOAuth) {
      const credentialsHome = sdk || env.CLAUDE_SECURESTORAGE_CONFIG_DIR === undefined
        ? home : env.CLAUDE_SECURESTORAGE_CONFIG_DIR.trim() || defaultHome;
      try {
        const raw = await readNativeProfileText(join(credentialsHome, '.credentials.json'), signal);
        const oauth = raw && JSON.parse(raw)?.claudeAiOauth;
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
    ...(sdk && { sdkReady: hasOAuth && !['ANTHROPIC_BASE_URL', ...credentialKeys].some((key) => present(settings?.env?.[key])) }),
    ...(configuredModel && { configuredModel }),
    ...(configuredEffort && { configuredEffort }),
  };
}

/** Read the user's native settings only. Discovery gets model metadata and configuration evidence. */
export async function detectClaudeNative(context, { requiresExplicitModel, sdk = false } = {}, state) {
  state ??= await context?.nativeRuntime?.inspect?.(context.signal);
  if (!state || (state.status !== 'ready' && state.status !== 'login-required')) return state;
  const { ready, custom, sdkReady, ...defaults } = await readConfiguration(context.signal, true, sdk);
  // A local custom provider (API key / gateway) is a first-class route. It must not
  // be punished for not carrying official OAuth credentials.
  const requiresSetup = requiresExplicitModel && !ready;
  const { reason, ...observed } = state;
  return {
    ...observed,
    ...defaults,
    status: ready ? 'ready' : 'login-required',
    ...(!ready && reason && { reason }),
    ...(!ready && {
      setupTarget: 'inline',
      setupHint: '请先在本机完成 Claude Code 登录（claude login），或在 ~/.claude/settings.json 配置可用的 API Key / 中转地址。',
    }),
    ...(custom && { configurationMode: 'custom' }),
    ...(ready && !custom && { configurationMode: 'native' }),
    ...(sdk && {
      supportsNativeTool: { sdk: sdkReady, cli: ready },
      ...(!sdkReady && ready && {
        defaultCarrier: 'cli',
        setupTarget: 'inline',
        setupHint: '本机网关可用。Claude SDK 需要本机订阅登录或显式选择托管 API Key 账号。',
      }),
    }),
    ...(requiresExplicitModel && { requiresExplicitModel }),
    requiresSetup,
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
