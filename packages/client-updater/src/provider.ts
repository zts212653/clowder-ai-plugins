import {
  normalizeHeaders,
  parseInsecureOrigin,
  type FetchLike,
  type NetworkPolicy,
} from './http.js';
import { selectTarget } from './manifest.js';
import { normalizeReleaseTag } from './semver.js';
import { loadManifest } from './source.js';
import type {
  CheckOptions,
  CheckResult,
  ClientInfo,
  PresentResult,
  UpdateProvider,
  UpdateProviderConfig,
} from './types.js';

const GITHUB_ASSET_ORIGINS = [
  'https://github.com',
  'https://objects.githubusercontent.com',
  'https://release-assets.githubusercontent.com',
];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function buildPolicy(config: UpdateProviderConfig): NetworkPolicy | null {
  const github = config.source === 'github-releases';
  if (!github && config.source !== 'generic-manifest') return null;
  if (github && ![config.owner, config.repo].every((name) => /^[\w-][\w.-]{0,99}$/.test(name))) return null;
  if (config.channel !== 'stable' && config.channel !== 'beta') return null;
  const address = github ? config.githubBase : config.manifestUrl;
  if (!address || !URL.canParse(address)) return null;
  const base = new URL(address);
  if (base.username || base.password || base.search || base.hash) return null;
  const trusted = parseInsecureOrigin(config.allowInsecureOrigin);
  if (trusted === null) return null;
  if (base.protocol !== 'https:') {
    if (base.protocol !== 'http:' || trusted !== base.origin) return null;
    const credentials = github ? config.githubToken : config.headers && Object.keys(config.headers).length;
    if (credentials && !/^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(base.hostname)) return null;
  }
  if (github && config.githubToken && /[\r\n\0]/.test(config.githubToken)) return null;
  if (!github && !normalizeHeaders(config.headers)) return null;
  const cdns = github && base.origin === 'https://api.github.com' ? GITHUB_ASSET_ORIGINS : [];
  return {
    allowedOrigins: new Set([base.origin, ...cdns]),
    insecureOrigins: new Set(trusted ? [trusted] : []),
  };
}

function normalizeInfo(value: unknown): ClientInfo | null {
  if (!isRecord(value)) return null;
  const { appVersion, shellVersion, runtimeVersion, platform, arch, installKind, capabilities, failedVersions } = value;
  if (typeof appVersion !== 'string' || appVersion.length > 256) return null;
  if (typeof shellVersion !== 'string' || shellVersion.length > 256) return null;
  if (typeof runtimeVersion !== 'string' || runtimeVersion.length > 256) return null;
  if (typeof platform !== 'string' || platform.length > 32) return null;
  if (typeof arch !== 'string' || arch.length > 32) return null;
  if (installKind !== 'installed' && installKind !== 'portable' && installKind !== 'dev') return null;
  if (!isRecord(capabilities)) return null;
  if (typeof capabilities.fastRuntime !== 'boolean' || typeof capabilities.fullInstaller !== 'boolean') return null;
  if (!Array.isArray(failedVersions) || failedVersions.length > 1_000) return null;
  if (!failedVersions.every((entry) => typeof entry === 'string' && entry.length <= 256)) return null;
  return {
    appVersion,
    shellVersion,
    runtimeVersion,
    platform,
    arch,
    installKind,
    capabilities: { fastRuntime: capabilities.fastRuntime, fullInstaller: capabilities.fullInstaller },
    failedVersions: [...failedVersions],
  };
}

function normalizedProgress(progress: unknown): number | null {
  if (typeof progress !== 'number' || !Number.isFinite(progress)) return null;
  return Math.min(1, Math.max(0, progress));
}

/**
 * Builds the Host-neutral provider. All credentials and origin policy stay inside
 * this closure; `check` returns only targets and public manifest locations.
 */
export function createUpdateProvider(
  config: UpdateProviderConfig,
  fetchImpl: FetchLike = globalThis.fetch,
): UpdateProvider {
  const policy = buildPolicy(config);

  return {
    async check(info: ClientInfo, options: CheckOptions): Promise<CheckResult> {
      const manual = options?.manual === true;
      const { autoCheck, autoDownload } = config;
      const empty = { autoCheck, autoDownload, target: null };
      if (!policy) {
        return {
          autoCheck: false, autoDownload: false, target: null,
          ...(manual ? { failure: 'configuration' as const } : {}),
        };
      }
      if (!manual && !autoCheck) return empty;
      const client = normalizeInfo(info);
      if (client?.installKind !== 'installed') return empty;
      const source = await loadManifest(config, policy, fetchImpl, options?.signal);
      if (source === 'no-release') return empty;
      if (!source) return manual ? { ...empty, failure: 'source' } : empty;
      const selection = selectTarget(source.manifest, client, config, policy);
      if (!selection) return empty;
      return { autoCheck, autoDownload, ...selection, manifestUrl: source.manifestUrl };
    },

    present,
  };
}

export function present(state: unknown): PresentResult | null {
  if (!isRecord(state)) return null;
  const phase = state.phase;
  if (phase === 'checking' || phase === 'idle') return null;
  const version = normalizeReleaseTag(state.version);
  if (!version && phase !== 'failed') return null;
  const label = version ? `v${version}` : '更新';
  if (phase === 'available') {
    return { text: `发现新版本 ${label} · 立即下载`, action: 'download' };
  }
  if (phase === 'downloading') {
    const progress = normalizedProgress(state.progress);
    return progress === null
      ? { text: `正在更新 ${label}` }
      : { text: `正在更新 ${label} · ${Math.round(progress * 100)}%`, progress };
  }
  if (phase === 'verifying') return { text: `正在校验 ${label}` };
  if (phase === 'ready') return { text: `${label} 已就绪 · 立即重启更新`, action: 'restart' };
  if (phase === 'applying') return { text: `正在应用 ${label} · 即将重启` };
  if (phase === 'failed') return { text: '更新失败 · 重试', action: 'retry' };
  return null;
}
