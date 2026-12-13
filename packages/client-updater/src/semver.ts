const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

function parseVersion(value: string): ParsedVersion | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256) return null;
  const match = SEMVER_PATTERN.exec(value);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (![major, minor, patch].every(Number.isSafeInteger)) return null;
  const prerelease = match[4] ? match[4].split('.') : [];
  for (const identifier of prerelease) {
    if (!/^[0-9A-Za-z-]+$/.test(identifier)) return null;
    // Semver numeric prerelease identifiers have no leading zeros.
    if (/^\d+$/.test(identifier) && identifier.length > 1 && identifier.startsWith('0')) return null;
  }
  return { major, minor, patch, prerelease };
}

/** Strict semver without a leading `v`; build metadata is accepted but never compared. */
export function isSemver(value: unknown): value is string {
  return typeof value === 'string' && parseVersion(value) !== null;
}

export function isPrereleaseVersion(value: unknown): boolean {
  return typeof value === 'string' && (parseVersion(value)?.prerelease.length ?? 0) > 0;
}

/** Accepts a release tag such as `v1.2.3` and returns canonical `1.2.3`. */
export function normalizeReleaseTag(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const tag = value.trim();
  const canonical = /^[vV]/.test(tag) ? tag.slice(1) : tag;
  return isSemver(canonical) ? canonical : null;
}

function compareIdentifier(left: string, right: string): number {
  const leftNumeric = /^\d+$/.test(left);
  const rightNumeric = /^\d+$/.test(right);
  if (leftNumeric && rightNumeric) {
    const a = BigInt(left);
    const b = BigInt(right);
    return a === b ? 0 : a < b ? -1 : 1;
  }
  if (leftNumeric) return -1;
  if (rightNumeric) return 1;
  return left === right ? 0 : left < right ? -1 : 1;
}

/** Semver precedence, ignoring build metadata. */
export function compareSemver(left: string, right: string): number | null {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) return null;
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const length = Math.max(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < length; index += 1) {
    const leftPart = a.prerelease[index];
    const rightPart = b.prerelease[index];
    if (leftPart === undefined) return -1;
    if (rightPart === undefined) return 1;
    const compared = compareIdentifier(leftPart, rightPart);
    if (compared !== 0) return compared;
  }
  return 0;
}

export function isNewerVersion(candidate: string, current: string): boolean {
  const compared = compareSemver(candidate, current);
  return compared !== null && compared > 0;
}

export function isSameVersion(left: string, right: string): boolean {
  return compareSemver(left, right) === 0;
}

/** Inclusive shell compatibility window. */
export function isWithinShellRange(version: string, min: string, max: string): boolean {
  const lower = compareSemver(version, min);
  const upper = compareSemver(version, max);
  const floor = compareSemver(min, max);
  return lower !== null && upper !== null && floor !== null && floor <= 0 && lower >= 0 && upper <= 0;
}

export function highestVersion(values: readonly string[]): string | null {
  let highest: string | null = null;
  for (const value of values) {
    if (!isSemver(value)) continue;
    if (highest === null || (compareSemver(value, highest) ?? 0) > 0) highest = value;
  }
  return highest;
}
