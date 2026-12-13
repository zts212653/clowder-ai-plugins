import { toAllowedUrl, type NetworkPolicy } from './http.js';
import {
  compareSemver,
  highestVersion,
  isNewerVersion,
  isPrereleaseVersion,
  isSameVersion,
  isSemver,
  isWithinShellRange,
  normalizeReleaseTag,
} from './semver.js';
import type {
  ClientInfo,
  FastRuntimeEntry,
  FullInstallerEntry,
  UpdateChannel,
  UpdateManifest,
  UpdateProviderConfig,
  UpdateTarget,
} from './types.js';

export const FAST_RUNTIME_ENTRY = 'packages/api/dist/index.js';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const isPositiveSafeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

const isAssetName = (value: unknown): value is string =>
  typeof value === 'string'
  && value.length > 0
  && value.length <= 255
  && !/[/\\\0\r\n]/.test(value)
  && value !== '.'
  && value !== '..';

const isHttpsOrHttpUrl = (value: unknown): value is string => {
  if (typeof value !== 'string' || value.length > 2_048) return false;
  try {
    const parsed = new URL(value);
    return (parsed.protocol === 'https:' || parsed.protocol === 'http:')
      && !parsed.username
      && !parsed.password;
  } catch {
    return false;
  }
};

export function normalizeSha256(value: unknown): string | null {
  return typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value) ? value.toLowerCase() : null;
}

function isIsoTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 64) return false;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return false;
  return Number.isFinite(Date.parse(value));
}

function parseFastEntry(value: unknown): FastRuntimeEntry | null {
  if (!isRecord(value)) return null;
  const sha256 = normalizeSha256(value.sha256);
  if (!sha256) return null;
  if (!isHttpsOrHttpUrl(value.url)) return null;
  if (!isPositiveSafeInteger(value.size)) return null;
  if (!isAssetName(value.assetName)) return null;
  if (!value.assetName.toLowerCase().endsWith('.tar.gz')) return null;
  if (!new URL(value.url).pathname.toLowerCase().endsWith('.tar.gz')) return null;
  if (value.entry !== FAST_RUNTIME_ENTRY) return null;
  const min = value.minShellVersion;
  const max = value.maxShellVersion;
  if (!isSemver(min) || !isSemver(max)) return null;
  if ((compareSemver(min, max) ?? 1) > 0) return null;
  return {
    minShellVersion: min,
    maxShellVersion: max,
    url: value.url,
    sha256,
    size: value.size,
    assetName: value.assetName,
    entry: FAST_RUNTIME_ENTRY,
  };
}

function parseFullEntry(value: unknown, key: string): FullInstallerEntry | null {
  if (!isRecord(value)) return null;
  const sha256 = normalizeSha256(value.sha256);
  if (!sha256) return null;
  if (!isHttpsOrHttpUrl(value.url)) return null;
  if (!isPositiveSafeInteger(value.size)) return null;
  if (!isAssetName(value.assetName)) return null;
  if (key.startsWith('win32-') && !value.assetName.toLowerCase().endsWith('.exe')) return null;
  return { url: value.url, sha256, size: value.size, assetName: value.assetName };
}

const PLATFORM_KEY = /^[a-z0-9]{1,32}-[a-z0-9]{1,32}$/;

/**
 * Validates the public update-manifest.json contract. Malformed per-platform track
 * entries are discarded rather than trusted; if the full installer track is not an
 * object at all the manifest is rejected.
 */
export function parseUpdateManifest(value: unknown): UpdateManifest | null {
  if (!isRecord(value)) return null;
  if (!isSemver(value.version)) return null;
  if (!isIsoTimestamp(value.publishedAt)) return null;
  if (typeof value.releaseNotes !== 'string') return null;
  const channel = value.channel;
  if (channel !== 'stable' && channel !== 'beta') return null;
  if (!isRecord(value.fullInstaller)) return null;

  const fullInstaller: Record<string, FullInstallerEntry> = {};
  for (const [key, raw] of Object.entries(value.fullInstaller)) {
    if (!PLATFORM_KEY.test(key)) continue;
    const parsed = parseFullEntry(raw, key);
    if (parsed) fullInstaller[key] = parsed;
  }

  const fastRuntime: Record<string, FastRuntimeEntry> = {};
  if (isRecord(value.fastRuntime)) {
    for (const [key, raw] of Object.entries(value.fastRuntime)) {
      if (!PLATFORM_KEY.test(key)) continue;
      const parsed = parseFastEntry(raw);
      if (parsed) fastRuntime[key] = parsed;
    }
  }

  return {
    version: value.version,
    publishedAt: value.publishedAt,
    releaseNotes: value.releaseNotes,
    channel: channel as UpdateChannel,
    ...(Object.keys(fastRuntime).length > 0 ? { fastRuntime } : {}),
    fullInstaller,
  };
}

export interface TargetSelection {
  target: UpdateTarget;
  fallback?: UpdateTarget;
}

function sameVersionListed(version: string, failedVersions: readonly string[]): boolean {
  return failedVersions.some((failed) => isSameVersion(version, normalizeReleaseTag(failed) ?? ''));
}

/**
 * Picks the fastest safe track for this exact Host and leaves the full installer as
 * fallback. A version that already failed on the fast track is never retried there;
 * it may only be repaired by an integrity-checked full installer.
 */
export function selectTarget(
  manifest: UpdateManifest,
  info: ClientInfo,
  config: UpdateProviderConfig,
  policy: NetworkPolicy,
): TargetSelection | null {
  if (!isSemver(info.appVersion)) return null;
  const current = highestVersion([info.appVersion, info.runtimeVersion]) ?? info.appVersion;
  if (!isNewerVersion(manifest.version, current)) return null;
  if (config.channel === 'stable' && (manifest.channel !== 'stable' || isPrereleaseVersion(manifest.version))) return null;
  if (!/^[a-z0-9]{1,32}$/.test(info.platform) || !/^[a-z0-9]{1,32}$/.test(info.arch)) return null;
  const key = `${info.platform}-${info.arch}`;
  const fastBlocked = sameVersionListed(manifest.version, info.failedVersions);

  let fallback: UpdateTarget | undefined;
  const full = manifest.fullInstaller[key];
  if (info.capabilities.fullInstaller && full) {
    const url = toAllowedUrl(full.url, policy);
    if (url) {
      fallback = {
        targetVersion: manifest.version,
        kind: 'full-installer',
        url: url.toString(),
        sha256: full.sha256,
        size: full.size,
        assetName: full.assetName,
        shellVersion: info.shellVersion,
      };
    }
  }

  const fast = manifest.fastRuntime?.[key];
  // A Host that advertises full-installer capability must always retain the
  // same-source full recovery track; never offer the fast track as its only path.
  if (info.capabilities.fullInstaller && !fallback) return null;
  if (
    fast
    && !fastBlocked
    && info.capabilities.fastRuntime
    && isWithinShellRange(info.shellVersion, fast.minShellVersion, fast.maxShellVersion)
  ) {
    const url = toAllowedUrl(fast.url, policy);
    if (url) {
      const target: UpdateTarget = {
        targetVersion: manifest.version,
        kind: 'fast-runtime',
        url: url.toString(),
        sha256: fast.sha256,
        size: fast.size,
        assetName: fast.assetName,
        shellVersion: info.shellVersion,
        minShellVersion: fast.minShellVersion,
        maxShellVersion: fast.maxShellVersion,
        entry: fast.entry,
      };
      return fallback ? { target, fallback } : { target };
    }
  }

  return fallback ? { target: fallback } : null;
}
