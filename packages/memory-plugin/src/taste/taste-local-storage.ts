import { createHash, randomUUID } from 'node:crypto';
import { constants, lstatSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { validTasteSourcePath } from './taste-memory-identity.js';

export function tasteTombstonePath(sourcePath: string): string {
  const digest = createHash('sha256').update(sourcePath).digest('hex');
  return sourcePath.startsWith('private/')
    ? `private/taste/.tombstones/${digest}.json`
    : `docs/taste/tombstones/${digest}.json`;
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
    const canonicalRoot = realpathSync(root);
    const candidate = resolve(canonicalRoot, tasteTombstonePath(sourcePath));
    const stat = lstatSync(candidate);
    if (!stat.isFile() || stat.isSymbolicLink()) return false;
    const canonicalFile = realpathSync(candidate);
    if (canonicalFile !== candidate) return false;
    const rel = relative(canonicalRoot, canonicalFile);
    return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel);
  } catch {
    return false;
  }
}

/** Symlink-safe read of one Taste vignette relative to an authorized root. */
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
    const names = (await readdir(join(root, directory))).sort();
    return names
      .map((name) => `${directory}/${name}`)
      .filter((sourcePath) => validTasteSourcePath(sourcePath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export function atomicWriteTasteFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, content, { encoding: 'utf8', flag: 'wx' });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}
