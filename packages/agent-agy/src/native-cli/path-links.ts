import { lstatSync, readlinkSync, realpathSync, rmdirSync, unlinkSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';

type StatLike = ReturnType<typeof lstatSync>;
export type NativeEntryKind = 'missing' | 'ordinary' | 'link' | 'unsafe';

export interface NativeEntryClassification {
  kind: NativeEntryKind;
  target?: string;
}

/** Windows paths compare case-insensitively; POSIX paths remain case-sensitive. */
export function sameNativePath(left: string, right: string): boolean {
  return relative(resolve(left), resolve(right)) === '';
}

/** Resolve a path through links without relying on lstat reporting junctions as symlinks. */
export function canonicalNativePath(path: string): string {
  return typeof realpathSync.native === 'function' ? realpathSync.native(path) : realpathSync(path);
}

function confirmedCanonicalPath(path: string): string | undefined {
  try {
    return canonicalNativePath(path);
  } catch {
    return undefined;
  }
}

/**
 * Classify an entry without conflating an unconfirmed path with a verified link.
 * Windows Node 24.18 exposes junctions as ordinary directories via lstat, so a
 * directory is compared against its real canonical parent plus basename.
 */
export function classifyNativeEntry(
  path: string,
  stat: StatLike | undefined = lstatSync(path, { throwIfNoEntry: false }),
): NativeEntryClassification {
  if (!stat) return { kind: 'missing' };
  if (stat.isSymbolicLink()) {
    const target = confirmedCanonicalPath(path);
    return target === undefined ? { kind: 'unsafe' } : { kind: 'link', target };
  }
  if (process.platform !== 'win32' || !stat.isDirectory()) return { kind: 'ordinary' };
  const target = confirmedCanonicalPath(path);
  if (target === undefined) return { kind: 'unsafe' };
  let expected: string;
  try {
    expected = join(canonicalNativePath(dirname(path)), basename(path));
  } catch {
    return { kind: 'unsafe' };
  }
  return sameNativePath(target, expected) ? { kind: 'ordinary' } : { kind: 'link', target };
}

/**
 * True when the entry itself is a symlink or Windows junction, or when its identity
 * cannot be confirmed. Unresolvable probes remain rejected by every caller.
 */
export function isNativeLink(path: string, stat: StatLike | undefined = lstatSync(path, { throwIfNoEntry: false })): boolean {
  const { kind } = classifyNativeEntry(path, stat);
  return kind === 'link' || kind === 'unsafe';
}

/** Resolve a verified link's target; Windows junctions use the native canonical path. */
export function nativeLinkTarget(path: string, stat?: StatLike): string {
  const entry = stat ?? lstatSync(path);
  const classification = classifyNativeEntry(path, entry);
  if (classification.kind !== 'link' || !classification.target) {
    throw new Error(`Path is not a confirmed link: ${path}`);
  }
  if (process.platform === 'win32') return classification.target;
  return resolve(dirname(path), readlinkSync(path));
}

function matchesExpectedTarget(target: string, expected: string): boolean {
  if (sameNativePath(target, expected)) return true;
  const canonicalExpected = confirmedCanonicalPath(expected);
  return canonicalExpected !== undefined && sameNativePath(target, canonicalExpected);
}

/** Remove only a verified link entry; never recursively delete a real directory or its target. */
export function removeNativeLink(path: string, expectedTarget?: string): void {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) return;
  const classification = classifyNativeEntry(path, entry);
  if (classification.kind === 'ordinary') throw new Error(`Refusing to remove a non-link path: ${path}`);
  if (classification.kind !== 'link' || !classification.target) {
    throw new Error(`Refusing to remove a link with an unconfirmed target: ${path}`);
  }
  if (expectedTarget !== undefined && !matchesExpectedTarget(classification.target, expectedTarget)) {
    throw new Error(`Refusing to remove a link with an unexpected target: ${path}`);
  }
  if (process.platform !== 'win32') {
    unlinkSync(path);
    return;
  }
  try {
    rmdirSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOTDIR' && code !== 'EACCES' && code !== 'EPERM') throw error;
    unlinkSync(path);
  }
}
