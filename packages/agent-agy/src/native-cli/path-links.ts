import { lstatSync, readlinkSync, realpathSync, rmdirSync, unlinkSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';

type StatLike = ReturnType<typeof lstatSync>;

/** Windows paths compare case-insensitively; POSIX paths remain case-sensitive. */
export function sameNativePath(left: string, right: string): boolean {
  return relative(resolve(left), resolve(right)) === '';
}

/** Resolve a path through links without relying on lstat reporting junctions as symlinks. */
export function canonicalNativePath(path: string): string {
  return typeof realpathSync.native === 'function' ? realpathSync.native(path) : realpathSync(path);
}

/**
 * True when the entry itself is a symlink or a Windows junction. Windows Node 24.18
 * exposes junctions as ordinary directories via lstat, so a directory is compared
 * against its real canonical parent plus basename. Unresolvable probes fail closed.
 */
export function isNativeLink(path: string, stat: StatLike | undefined = lstatSync(path, { throwIfNoEntry: false })): boolean {
  if (!stat) return false;
  if (stat.isSymbolicLink()) return true;
  if (process.platform !== 'win32' || !stat.isDirectory()) return false;
  try {
    const actual = canonicalNativePath(path);
    const expected = join(canonicalNativePath(dirname(path)), basename(path));
    return !sameNativePath(actual, expected);
  } catch {
    // A directory whose real identity cannot be established is not safe to follow.
    return true;
  }
}

/** Resolve a verified link's target; Windows junctions use the native canonical path. */
export function nativeLinkTarget(path: string, stat?: StatLike): string {
  const entry = stat ?? lstatSync(path);
  if (!isNativeLink(path, entry)) throw new Error(`Path is not a link: ${path}`);
  if (process.platform === 'win32') return canonicalNativePath(path);
  return resolve(dirname(path), readlinkSync(path));
}

/** Remove only a verified link entry; never recursively delete a real directory or its target. */
export function removeNativeLink(path: string): void {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) return;
  if (!isNativeLink(path, entry)) throw new Error(`Refusing to remove a non-link path: ${path}`);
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
