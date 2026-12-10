import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import type { LibraryWriteDispatch } from '@clowder-ai/plugin-memory-contract/library';
import type { PluginActionContext } from '@clowder-ai/plugin-sdk';
import { matchGlob } from '../indexer/CatCafeScanner.js';
import { type SecretFinding, SecretScanner } from '../indexer/SecretScanner.js';

const excludedDirectories = new Set([
  'node_modules', '.git', '.hg', '.svn', 'dist', 'build', 'out', '.next', '.nuxt',
  '__pycache__', '.tox', 'target', 'vendor', '.claude', '.obsidian',
]);

export async function previewLibraryBinding(
  input: Extract<LibraryWriteDispatch, { operation: 'library.bind_dry_run' }>['input'],
  actor: PluginActionContext,
) {
  const deadline = AbortSignal.timeout(5_000);
  const signal = actor.signal ? AbortSignal.any([actor.signal, deadline]) : deadline;
  await actor.assertCurrent();
  const canonical = await realpath(input.root).catch(() => undefined);
  const source = canonical && await stat(canonical).catch(() => undefined);
  if (!canonical || !source || !source.isDirectory()) {
    return { status: 400, error: 'Root path is not a valid directory: ' + input.root } as const;
  }
  const root = canonical;
  const exclude = input.exclude ?? [];
  const secretDetails: SecretFinding[] = [];
  let totalFiles = 0;
  let markdownFiles = 0;
  let excludedDirs = 0;
  let excludedFiles = 0;

  async function walk(directory: string, depth: number) {
    if (depth > 10) return;
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      signal.throwIfAborted();
      if (!entry.isDirectory() && !entry.isFile()) continue;
      const path = join(directory, entry.name);
      const file = relative(root, path);
      const excluded = exclude.some((pattern) => matchGlob(pattern, file.split(sep).join('/')));
      if (entry.isDirectory()) {
        if (excludedDirectories.has(entry.name) || excluded) excludedDirs++;
        else await walk(path, depth + 1);
      } else if (excluded) {
        excludedFiles++;
      } else {
        totalFiles++;
        if (!entry.name.endsWith('.md')) continue;
        markdownFiles++;
        const content = await readFile(path, { encoding: 'utf8', signal }).catch(() => undefined);
        signal.throwIfAborted();
        if (content !== undefined) secretDetails.push(...SecretScanner.scan(content, file));
      }
    }
  }
  await walk(root, 0);
  signal.throwIfAborted();
  await actor.assertCurrent();
  return {
    root: input.root, totalFiles, markdownFiles, excludedDirs, excludedFiles,
    authorityHits: markdownFiles ? { [input.authorityCeiling ?? 'validated']: markdownFiles } : {},
    secretFindings: secretDetails.length,
    secretDetails,
    safe: secretDetails.length === 0,
  };
}