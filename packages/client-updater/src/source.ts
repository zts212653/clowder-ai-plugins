import { fetchText, publicUrl, toAllowedUrl, type FetchLike, type NetworkPolicy } from './http.js';
import { parseUpdateManifest } from './manifest.js';
import { compareSemver, isPrereleaseVersion, normalizeReleaseTag } from './semver.js';
import type { UpdateManifest, UpdateProviderConfig } from './types.js';

const MANIFEST_ASSET_NAME = 'update-manifest.json';
const USER_AGENT = 'clowder-ai-client-updater/0.1';
const MAX_RELEASES = 10;

interface ReleaseAsset {
  name: string;
  url: string;
}

interface ReleaseCandidate {
  version: string;
  publishedAt: number;
  manifestUrl: string;
}

export interface SourceResult {
  manifest: UpdateManifest;
  manifestUrl: string;
}

type ManifestResult = SourceResult | 'no-release' | null;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

function parseAsset(value: unknown): ReleaseAsset | null {
  if (!isRecord(value)) return null;
  if (value.name !== MANIFEST_ASSET_NAME) return null;
  const url = typeof value.browser_download_url === 'string' ? value.browser_download_url : null;
  return url ? { name: MANIFEST_ASSET_NAME, url } : null;
}

function releaseCandidates(payload: readonly unknown[], channel: 'stable' | 'beta'): ReleaseCandidate[] {
  const candidates: ReleaseCandidate[] = [];
  for (const value of payload.slice(0, MAX_RELEASES)) {
    if (!isRecord(value)) continue;
    if (value.draft === true) continue;
    if (channel === 'stable' && value.prerelease === true) continue;
    const version = normalizeReleaseTag(value.tag_name);
    if (!version) continue;
    if (channel === 'stable' && isPrereleaseVersion(version)) continue;
    const assets = Array.isArray(value.assets) ? value.assets : [];
    const asset = assets.map(parseAsset).find((candidate): candidate is ReleaseAsset => candidate !== null);
    if (!asset) continue;
    const published = typeof value.published_at === 'string' ? Date.parse(value.published_at) : Number.NaN;
    candidates.push({
      version,
      publishedAt: Number.isFinite(published) ? published : 0,
      manifestUrl: asset.url,
    });
  }
  candidates.sort((left, right) => {
    const compared = compareSemver(left.version, right.version);
    if (compared !== null && compared !== 0) return -compared;
    return right.publishedAt - left.publishedAt;
  });
  return candidates;
}

function githubApiUrl(base: string, owner: string, repo: string): string {
  const root = base.replace(/\/+$/, '');
  return `${root}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases?per_page=${MAX_RELEASES}`;
}

/**
 * Public GitHub Releases adapter: choose the newest matching semver release that
 * carries an `update-manifest.json` asset, then read that manifest without the API
 * token (asset hosts never receive the private credential).
 */
async function loadGithubManifest(
  config: UpdateProviderConfig,
  policy: NetworkPolicy,
  fetchImpl: FetchLike,
  signal?: AbortSignal,
): Promise<ManifestResult> {
  const apiUrl = githubApiUrl(config.githubBase, config.owner, config.repo);
  const api = toAllowedUrl(apiUrl, policy);
  if (!api) return null;
  const headers: Record<string, string> = {
    accept: 'application/vnd.github+json',
    'user-agent': USER_AGENT,
    'x-github-api-version': '2022-11-28',
  };
  if (config.githubToken) headers.authorization = `Bearer ${config.githubToken}`;
  const body = await fetchText(api.toString(), { policy, fetchImpl, headers, signal });
  if (body === null) return null;
  const payload = parseJson(body);
  if (!Array.isArray(payload)) return null;
  // A valid list without a usable release is a normal "no update", not a source error.
  const candidate = releaseCandidates(payload, config.channel)[0];
  if (!candidate) return 'no-release';

  const manifestBody = await fetchText(candidate.manifestUrl, {
    policy,
    fetchImpl,
    headers: { accept: 'application/json', 'user-agent': USER_AGENT },
    signal,
  });
  if (manifestBody === null) return null;
  const manifest = parseUpdateManifest(parseJson(manifestBody));
  if (!manifest || manifest.version !== candidate.version) return null;
  const manifestUrl = publicUrl(candidate.manifestUrl);
  if (!manifestUrl) return null;
  return { manifest, manifestUrl };
}

/** Internal/static adapter; optional headers go only to the configured manifest origin. */
async function loadGenericManifest(
  config: UpdateProviderConfig,
  policy: NetworkPolicy,
  fetchImpl: FetchLike,
  signal?: AbortSignal,
): Promise<ManifestResult> {
  if (!config.manifestUrl) return null;
  const manifestUrl = toAllowedUrl(config.manifestUrl, policy);
  if (!manifestUrl) return null;
  const headers: Record<string, string> = {
    accept: 'application/json',
    'user-agent': USER_AGENT,
    ...(config.headers ?? {}),
  };
  const body = await fetchText(manifestUrl.toString(), { policy, fetchImpl, headers, signal });
  if (body === null) return null;
  const manifest = parseUpdateManifest(parseJson(body));
  if (!manifest) return null;
  const surfaced = publicUrl(manifestUrl.toString());
  if (!surfaced) return null;
  return { manifest, manifestUrl: surfaced };
}

export function loadManifest(
  config: UpdateProviderConfig,
  policy: NetworkPolicy,
  fetchImpl: FetchLike,
  signal?: AbortSignal,
): Promise<ManifestResult> {
  return config.source === 'github-releases'
    ? loadGithubManifest(config, policy, fetchImpl, signal)
    : loadGenericManifest(config, policy, fetchImpl, signal);
}
