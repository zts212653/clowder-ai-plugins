import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { access } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { type PublishedTasteSnapshot, publishedTasteSnapshot } from './PublishedTasteSnapshot.js';

const execFileAsync = promisify(execFile);

function isUnavailableGit(error: unknown): boolean {
  const { code, stderr } = error as { code?: unknown; stderr?: string };
  return code === 'ENOENT' ||
    (code === 128 && /^fatal: (?:not a git repository\b|detected dubious ownership\b)/.test(stderr ?? ''));
}

export interface TasteRepository {
  canonicalRoot(): string;
  canonicalRootAsync?(): Promise<string>;
  privateRoot?(): string | undefined;
  localPublicRoot?(): string | undefined;
  approvalLockKey(): string;
  publishedSnapshot?(): Promise<PublishedTasteSnapshot | null>;
}

export interface PublishableTasteRepository extends TasteRepository {
  gitCheckoutRoot(): string;
}

interface GitWorktree {
  path: string;
  branch?: string;
}

function runGit(projectRoot: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd: projectRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 5000,
  }).trim();
}

function parseWorktrees(raw: string): GitWorktree[] {
  const worktrees: GitWorktree[] = [];
  let current: GitWorktree | undefined;

  for (const field of raw.split('\0')) {
    if (field.startsWith('worktree ')) {
      if (current) worktrees.push(current);
      current = { path: field.slice('worktree '.length) };
    } else if (field.startsWith('branch ') && current) {
      current.branch = field.slice('branch '.length);
    }
  }
  if (current) worktrees.push(current);
  return worktrees;
}

/**
 * Canonical F221 Taste repository.
 *
 * Public Taste remains Git-tracked, so its durable root is the worktree that
 * actually owns refs/heads/main in the same Git repository. Runtime/workspace
 * environment roots are intentionally not consulted: production may point both
 * at runtime/main-sync, and neither variable is a canonical-main locator.
 */
export class FileTasteRepository implements PublishableTasteRepository {
  private readonly projectRoot?: string;

  constructor(
    projectRoot?: string,
    private readonly privateDataRoot?: string,
    private readonly localPublicDataRoot?: string,
  ) {
    this.projectRoot = projectRoot ? resolve(projectRoot) : undefined;
  }

  privateRoot() {
    return this.privateDataRoot;
  }

  localPublicRoot() {
    return this.localPublicDataRoot;
  }

  canonicalRoot(): string {
    if (!this.projectRoot) {
      throw new Error('Taste repository has no configured Git project root');
    }
    const repositoryRoot = runGit(this.projectRoot, ['rev-parse', '--show-toplevel']);
    const raw = execFileSync('git', ['worktree', 'list', '--porcelain', '-z'], {
      cwd: repositoryRoot,
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const mainWorktree = parseWorktrees(raw).find((worktree) => worktree.branch === 'refs/heads/main');

    if (!mainWorktree || !existsSync(mainWorktree.path)) {
      throw new Error(`Taste repository cannot find a checked-out refs/heads/main worktree from "${this.projectRoot}"`);
    }
    return resolve(mainWorktree.path);
  }

  async canonicalRootAsync(): Promise<string> {
    if (!this.projectRoot) {
      throw new Error('Taste repository has no configured Git project root');
    }
    const { stdout: repositoryRoot } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], {
      cwd: this.projectRoot,
      encoding: 'utf8',
      timeout: 5000,
    });
    const { stdout } = await execFileAsync('git', ['worktree', 'list', '--porcelain', '-z'], {
      cwd: repositoryRoot.trim(),
      encoding: 'utf8',
      timeout: 5000,
    });
    const mainWorktree = parseWorktrees(stdout).find((worktree) => worktree.branch === 'refs/heads/main');
    if (!mainWorktree)
      throw new Error(`Taste repository cannot find a checked-out refs/heads/main worktree from "${this.projectRoot}"`);
    await access(mainWorktree.path);
    return resolve(mainWorktree.path);
  }

  gitCheckoutRoot(): string {
    if (!this.projectRoot) {
      throw new Error('Taste repository has no configured Git project root');
    }
    return resolve(runGit(this.projectRoot, ['rev-parse', '--show-toplevel']));
  }

  async publishedSnapshot(): Promise<PublishedTasteSnapshot | null> {
    if (!this.projectRoot) return null;
    try {
      return await publishedTasteSnapshot(this.projectRoot);
    } catch (error) {
      if (isUnavailableGit(error)) return null;
      throw error;
    }
  }

  async publicationSource(): Promise<'no_git' | 'published' | 'not_published'> {
    if (this.localPublicDataRoot) return 'published';
    if (!this.projectRoot) return 'no_git';
    let inside: string;
    try {
      const result = await execFileAsync('git', ['rev-parse', '--is-inside-work-tree'], {
        cwd: this.projectRoot, encoding: 'utf8', timeout: 5000, env: { ...process.env, LC_ALL: 'C' },
      });
      inside = result.stdout.trim();
    } catch (error) {
      if (isUnavailableGit(error)) return 'no_git';
      throw error;
    }
    if (inside !== 'true') return 'no_git';
    return await this.publishedSnapshot() ? 'published' : 'not_published';
  }

  approvalLockKey(): string {
    if (!this.projectRoot) {
      return join(resolve(this.localPublicDataRoot ?? this.privateDataRoot ?? '.'), 'cat-cafe-taste-publication');
    }
    const checkoutRoot = this.gitCheckoutRoot();
    const commonDir = resolve(checkoutRoot, runGit(checkoutRoot, ['rev-parse', '--git-common-dir']));
    return join(commonDir, 'cat-cafe-taste-publication');
  }
}

/** Resolve afresh per operation; injected in-memory repositories remain compatible. */
export function resolveCanonicalTasteRoot(repository: TasteRepository): Promise<string> {
  return repository.canonicalRootAsync ? repository.canonicalRootAsync() : Promise.resolve(repository.canonicalRoot());
}
