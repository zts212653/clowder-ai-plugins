import { normalizeHeaders, parseInsecureOrigin } from './http.js';
import { createUpdateProvider, present } from './provider.js';
import type {
  CheckResult,
  ClientInfo,
  PresentResult,
  UpdateProvider,
  UpdateProviderConfig,
} from './types.js';

export * from './types.js';
export { createUpdateProvider } from './provider.js';

export interface PluginHost {
  config?: { get(key: string): Promise<unknown> };
  secrets?: { get(key: string): Promise<string | undefined> };
  log?: (level: string, message: string, fields?: Record<string, unknown>) => void;
}

export interface ClientUpdateActions {
  'clientUpdates.check': (input: unknown) => Promise<CheckResult>;
  'clientUpdates.present': (state: unknown) => PresentResult | null;
}

const DISABLED_RESULT = (): CheckResult => ({ autoCheck: false, autoDownload: false, target: null });

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function asBoolean(value: unknown, fallback: boolean): boolean | null {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1' || normalized === 'yes' || normalized === 'on') return true;
    if (normalized === 'false' || normalized === '0' || normalized === 'no' || normalized === 'off') return false;
  }
  return null;
}

/** Secrets never enter the proposal or the presentation RPC. */
export async function readPluginConfig(host: PluginHost): Promise<UpdateProviderConfig | null> {
  const keys = ['source', 'owner', 'repo', 'githubBase', 'manifestUrl', 'channel', 'autoCheck', 'autoDownload', 'allowInsecureOrigin'];
  try {
    const raw = Object.fromEntries(await Promise.all(keys.map(async (key) => [key, await host.config?.get(key)] as const)));
    const source = asString(raw.source) ?? 'github-releases';
    const channel = asString(raw.channel) ?? 'stable';
    if (source !== 'github-releases' && source !== 'generic-manifest') return null;
    if (channel !== 'stable' && channel !== 'beta') return null;
    const autoCheck = asBoolean(raw.autoCheck, true);
    const autoDownload = asBoolean(raw.autoDownload, true);
    const allowInsecureOrigin = parseInsecureOrigin(raw.allowInsecureOrigin);
    if (autoCheck === null || autoDownload === null || allowInsecureOrigin === null) return null;
    const config: UpdateProviderConfig = {
      source, channel, autoCheck, autoDownload,
      owner: asString(raw.owner) ?? 'zts212653',
      repo: asString(raw.repo) ?? 'clowder-ai',
      githubBase: asString(raw.githubBase) ?? 'https://api.github.com',
      allowInsecureOrigin,
    };
    if (source === 'generic-manifest') {
      config.manifestUrl = asString(raw.manifestUrl);
      if (!config.manifestUrl) return null;
      const secret = asString(await host.secrets?.get('headers'));
      if (secret) {
        const headers = normalizeHeaders(JSON.parse(secret));
        if (!headers) return null;
        config.headers = headers;
      }
    } else {
      config.githubToken = asString(await host.secrets?.get('githubToken'));
    }
    return config;
  } catch {
    return null;
  }
}

export default {
  create(_manifest?: unknown) {
    return {
      async start(host: PluginHost) {
        const config = await readPluginConfig(host);
        let provider: UpdateProvider | null | undefined = config && createUpdateProvider(config);
        if (!config) host.log?.('warn', 'client-updater configuration is invalid; background checks are disabled');

        const actions: ClientUpdateActions = {
          async 'clientUpdates.check'(input: unknown) {
            const request = input !== null && typeof input === 'object'
              ? input as { info?: unknown; manual?: unknown }
              : {};
            const manual = request.manual === true;
            if (!provider) {
              return provider === null && manual
                ? { ...DISABLED_RESULT(), failure: 'configuration' as const }
                : DISABLED_RESULT();
            }
            return provider.check(request.info as ClientInfo, { manual });
          },
          'clientUpdates.present': present,
        };

        return {
          actions,
          async configRefresh() {
            const next = await readPluginConfig(host);
            if (!next) {
              provider = null;
              throw new Error('invalid client-updater configuration');
            }
            provider = createUpdateProvider(next);
          },
          stop() {
            provider = undefined;
          },
        };
      },
    };
  },
};
