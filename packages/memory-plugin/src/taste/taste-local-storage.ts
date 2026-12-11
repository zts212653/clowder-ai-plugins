import { createHash, randomUUID } from 'node:crypto';
import {
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from 'node:path';
import type { PublishedTasteSnapshot } from './PublishedTasteSnapshot.js';
import { resolveCanonicalTasteRoot, type TasteRepository } from './TasteRepository.js';
import { validTasteSourcePath } from './taste-memory-identity.js';

export class TasteLocalPathBoundaryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TasteLocalPathBoundaryError';
  }
}

export function tasteTombstonePath(sourcePath: string): string {
  const digest = createHash('sha256').update(sourcePath).digest('hex');
  return sourcePath.startsWith('private/')
    ? `private/taste/.tombstones/${digest}.json`
    : `docs/taste/tombstones/${digest}.json`;
}

function splitAuthorizedRelativePath(relativePath: string): string[] {
  if (!relativePath || isAbsolute(relativePath) || relativePath.includes('\\')) {
    throw new TasteLocalPathBoundaryError(`Invalid Taste relative path: ${relativePath}`);
  }
  const normalized = posix.normalize(relativePath);
  if (normalized !== relativePath || normalized === '.' || normalized.startsWith('../') || normalized === '..') {
    throw new TasteLocalPathBoundaryError(`Invalid Taste relative path: ${relativePath}`);
  }
  const segments = relativePath.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    throw new TasteLocalPathBoundaryError(`Invalid Taste relative path: ${relativePath}`);
  }
  return segments;
}

function assertStrictlyInsideRoot(canonicalRoot: string, candidate: string): void {
  const rel = relative(canonicalRoot, candidate);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new TasteLocalPathBoundaryError(`Taste path escapes authorized root: ${candidate}`);
  }
}

function lstatSyncOrNull(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function resolveContainedTargetSync(
  root: string,
  relativePath: string,
  options: { createParents: boolean },
): { canonicalRoot: string; target: string } | null {
  const segments = splitAuthorizedRelativePath(relativePath);
  if (!existsSync(root)) {
    if (!options.createParents) return null;
    mkdirSync(root, { recursive: true });
  }
  const canonicalRoot = realpathSync(root);
  if (!lstatSync(canonicalRoot).isDirectory()) {
    throw new TasteLocalPathBoundaryError(`Authorized Taste root is not a directory: ${root}`);
  }
  let current = canonicalRoot;
  for (const dirSegment of segments.slice(0, -1)) {
    current = join(current, dirSegment);
    assertStrictlyInsideRoot(canonicalRoot, current);
    const stat = lstatSyncOrNull(current);
    if (!stat) {
      if (!options.createParents) return null;
      mkdirSync(current);
      if (realpathSync(current) !== current) {
        throw new TasteLocalPathBoundaryError(`Taste parent directory resolved outside canonical root: ${current}`);
      }
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new TasteLocalPathBoundaryError(`Taste parent path is not a real directory: ${current}`);
    }
    if (realpathSync(current) !== current) {
      throw new TasteLocalPathBoundaryError(`Taste parent directory traverses a symlink: ${current}`);
    }
  }
  const target = join(current, segments[segments.length - 1]!);
  assertStrictlyInsideRoot(canonicalRoot, target);
  const leafStat = lstatSyncOrNull(target);
  if (leafStat) {
    if (leafStat.isSymbolicLink() || !leafStat.isFile()) {
      throw new TasteLocalPathBoundaryError(`Taste target path is not a regular file: ${target}`);
    }
    if (realpathSync(target) !== target) {
      throw new TasteLocalPathBoundaryError(`Taste target path traverses a symlink: ${target}`);
    }
  }
  return { canonicalRoot, target };
}

/** Symlink-safe synchronous read of a file contained strictly inside `root`. Throws on symlink/escape/non-file. */
export function readContainedTasteFileSync(root: string, relativePath: string): string | null {
  const resolved = resolveContainedTargetSync(root, relativePath, { createParents: false });
  if (!resolved) return null;
  const stat = lstatSyncOrNull(resolved.target);
  if (!stat) return null;
  return readFileSync(resolved.target, 'utf8');
}

/** Symlink-safe atomic write of a file contained strictly inside `root`. */
export function atomicWriteContainedTasteFile(root: string, relativePath: string, content: string): void {
  const resolved = resolveContainedTargetSync(root, relativePath, { createParents: true });
  if (!resolved) {
    throw new TasteLocalPathBoundaryError(`Unable to resolve Taste write target: ${relativePath}`);
  }
  const { canonicalRoot, target } = resolved;
  const parentDir = dirname(target);
  assertStrictlyInsideRoot(canonicalRoot, parentDir);
  const temporary = join(parentDir, `.${basename(target)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, content, { encoding: 'utf8', flag: 'wx' });
    // Re-verify parent and target before atomic rename to keep boundary enforcement tight.
    if (realpathSync(parentDir) !== parentDir) {
      throw new TasteLocalPathBoundaryError(`Taste parent directory changed before rename: ${parentDir}`);
    }
    const existingLeaf = lstatSyncOrNull(target);
    if (existingLeaf && (existingLeaf.isSymbolicLink() || !existingLeaf.isFile())) {
      throw new TasteLocalPathBoundaryError(`Taste target path is not a regular file: ${target}`);
    }
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** Symlink-safe deletion of a regular file contained strictly inside `root`. */
export function removeContainedTasteFile(root: string, relativePath: string): void {
  const resolved = resolveContainedTargetSync(root, relativePath, { createParents: false });
  if (!resolved) return;
  const stat = lstatSyncOrNull(resolved.target);
  if (!stat) return;
  rmSync(resolved.target);
}

export async function hasLocalTasteTombstone(root: string, sourcePath: string): Promise<boolean> {
  try {
    const canonicalRoot = await realpath(root);
    const candidate = resolve(canonicalRoot, tasteTombstonePath(sourcePath));
    const stat = await lstat(candidate);
    if (!stat.isFile() || stat.isSymbolicLink()) return false;
    const canonicalFile = await realpath(candidate);
    if (canonicalFile !== candidate) return false;
    const rel = relative(canonicalRoot, canonicalFile);
    return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel);
  } catch {
    return false;
  }
}

export function hasLocalTasteTombstoneSync(root: string, sourcePath: string): boolean {
  try {
    return readContainedTasteFileSync(root, tasteTombstonePath(sourcePath)) !== null;
  } catch {
    return false;
  }
}

/** Symlink-safe async read of one Taste vignette relative to an authorized root. */
export async function readSafeTasteFile(root: string, sourcePath: string): Promise<string | null> {
  try {
    const canonicalRoot = await realpath(root);
    const candidate = resolve(canonicalRoot, sourcePath);
    const canonicalFile = await realpath(candidate);
    if (canonicalFile !== candidate) return null;
    const rel = relative(canonicalRoot, canonicalFile);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
    const handle = await open(canonicalFile, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const opened = await handle.stat();
      const current = await lstat(canonicalFile);
      if (!opened.isFile() || current.dev !== opened.dev || current.ino !== opened.ino) return null;
      if ((await realpath(canonicalFile)) !== canonicalFile) return null;
      return await handle.readFile('utf8');
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

export async function listLocalTasteDirectory(
  root: string,
  directory: 'docs/taste/vignettes' | 'private/taste',
): Promise<string[]> {
  try {
    const canonicalRoot = await realpath(root);
    let current = canonicalRoot;
    for (const segment of directory.split('/')) {
      current = join(current, segment);
      const stat = await lstat(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return [];
      if ((await realpath(current)) !== current) return [];
    }
    const names = (await readdir(current)).sort();
    return names
      .map((name) => `${directory}/${name}`)
      .filter((sourcePath) => validTasteSourcePath(sourcePath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export interface ResolvedTasteReadRoots {
  localPublicRoot: string | undefined;
  privateRoot: string | undefined;
  canonicalRoot: string | undefined;
  published: PublishedTasteSnapshot | null | undefined;
}

/**
 * Unified root resolution across Taste browse and Cue readers:
 * 1. Custom non-snapshot repository (no publishedSnapshot, no localPublicRoot) -> canonicalRoot mandatory.
 * 2. Installation-local or explicit privateRoot -> never probes refs/heads/main worktree.
 * 3. Legacy Git-only repository -> probes canonical main once to preserve main/private/taste without crashing detached checkouts.
 */
export async function resolveTasteReadRoots(repository: TasteRepository): Promise<ResolvedTasteReadRoots> {
  const localPublicRoot = repository.localPublicRoot?.();
  const explicitPrivateRoot = repository.privateRoot?.();
  const published = repository.publishedSnapshot ? await repository.publishedSnapshot() : undefined;

  if (published === undefined && !localPublicRoot) {
    const canonicalRoot = await resolveCanonicalTasteRoot(repository);
    return {
      localPublicRoot: undefined,
      privateRoot: explicitPrivateRoot ?? canonicalRoot,
      canonicalRoot,
      published: undefined,
    };
  }

  if (localPublicRoot || explicitPrivateRoot) {
    return {
      localPublicRoot,
      privateRoot: explicitPrivateRoot,
      canonicalRoot: undefined,
      published,
    };
  }

  let canonicalRoot: string | undefined;
  try {
    canonicalRoot = await resolveCanonicalTasteRoot(repository);
  } catch {
    canonicalRoot = undefined;
  }
  return {
    localPublicRoot: undefined,
    privateRoot: canonicalRoot,
    canonicalRoot,
    published,
  };
}
