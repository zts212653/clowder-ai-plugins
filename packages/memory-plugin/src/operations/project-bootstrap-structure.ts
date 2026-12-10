import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import type { ProjectBootstrapSummary } from '@clowder-ai/plugin-memory-contract/maintenance';
import { z } from 'zod';

const secretPatterns = [/^\.env/, /\.key$/, /\.pem$/, /^credentials/i, /^secrets$/];
const skipped = new Set(['.git', 'node_modules', '.next', 'dist', 'build', '.cache', 'coverage']);
const included = (name: string) => !skipped.has(name) && !name.startsWith('.') && !secretPatterns.some((pattern) => pattern.test(name));
const technology = [
  ['package.json', 'node'], ['tsconfig.json', 'typescript'], ['Cargo.toml', 'rust'],
  ['pyproject.toml', 'python'], ['go.mod', 'go'], ['Gemfile', 'ruby'],
  ['build.gradle', 'java'], ['pom.xml', 'java'], ['composer.json', 'php'],
] as const;
const repoPackage = z.object({ workspaces: z.union([
  z.string().array(),
  z.object({ packages: z.string().array().optional() }),
]).optional() });

async function contained(root: string, path: string) {
  const canonical = await realpath(path).catch(() => undefined);
  if (!canonical) return;
  const suffix = relative(root, canonical);
  if (!isAbsolute(suffix) && !suffix.split(sep).includes('..')) return canonical;
}

export async function scanProjectBootstrap(projectPath: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const entries = await readdir(projectPath, { withFileTypes: true });
  const names = new Set(entries.map(({ name }) => name));
  const dirStructure = entries.filter((entry) => entry.isDirectory() && included(entry.name)).map(({ name }) => name);
  const techStack = (await Promise.all(technology.map(async ([file, name]) =>
    names.has(file) && await contained(projectPath, join(projectPath, file)) ? name : undefined,
  ))).filter((name) => name !== undefined);
  return { projectName: basename(projectPath), techStack, dirStructure };
}

export async function extractProjectBootstrap(
  root: string,
  scan: Awaited<ReturnType<typeof scanProjectBootstrap>>,
  signal: AbortSignal,
): Promise<ProjectBootstrapSummary> {
  const docsList: ProjectBootstrapSummary['docsList'] = [];
  const tierCoverage: Record<string, number> = {};
  async function walk(directory: string, depth: number) {
    if (depth > 3 || docsList.length >= 500) return;
    const entries = await readdir(directory).catch(() => []);
    for (const name of entries) {
      signal.throwIfAborted();
      if (docsList.length >= 500) break;
      if (!included(name)) continue;
      const lexical = join(directory, name);
      const canonical = await contained(root, lexical);
      if (!canonical) continue;
      const type = await stat(canonical).catch(() => undefined);
      if (type?.isDirectory()) {
        await walk(lexical, depth + 1);
        continue;
      }
      if (!type?.isFile()) continue;
      const path = relative(root, lexical).split(sep).join('/');
      const tier = /(?:^|\/)(?:README|ARCHITECTURE|CONTRIBUTING)|^docs\/.*\.md$/iu.test(path)
        ? 'authoritative'
        : /(?:^|\/)CHANGELOG/iu.test(path) ? 'soft_clue' : /\.md$/iu.test(path) ? 'derived' : null;
      if (!tier) continue;
      docsList.push({ path, tier });
      tierCoverage[tier] = (tierCoverage[tier] ?? 0) + 1;
    }
  }

  const packagePath = await contained(root, join(root, 'package.json'));
  const coreModules: string[] = [];
  if (packagePath) {
    try {
      const { workspaces } = repoPackage.parse(JSON.parse(await readFile(packagePath, 'utf8')));
      for (const pattern of Array.isArray(workspaces) ? workspaces : workspaces?.packages ?? []) {
        signal.throwIfAborted();
        const directory = await contained(root, join(root, pattern.replace(/\/\*$/u, '')));
        if (!directory) continue;
        const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
        coreModules.push(...entries.filter((entry) => entry.isDirectory()).map(({ name }) => name));
      }
    } catch {
      signal.throwIfAborted();
    }
  }
  await walk(root, 0);
  signal.throwIfAborted();
  return { ...scan, coreModules, docsList, tierCoverage, kindCoverage: {} };
}
