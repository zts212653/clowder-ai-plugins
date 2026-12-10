import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { basename, isAbsolute, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  type ProjectBootstrapProgress,
  type ProjectBootstrapResult,
  type ProjectBootstrapSummary,
  projectBootstrapRequestSchema,
} from '@clowder-ai/plugin-memory-contract/maintenance';
import type { ModulePluginHostShape, PluginActionContext } from '@clowder-ai/plugin-sdk';
import type { OwnedLibraryCatalog } from '../library/owned-library-catalog.js';
import { libraryVectorSchedule } from '../library/owned-library-vector-rebuild.js';
import type { openMemoryStorage } from '../open-memory-storage.js';
import { extractProjectBootstrap, scanProjectBootstrap } from './project-bootstrap-structure.js';
import { dispatchProjectIndex } from './project-index-state.js';

const git = promisify(execFile);
const typeNames = {
  decision: 'decision', plan: 'phase', feature: 'feature', architecture: 'architecture', lesson: 'lesson',
  research: 'research', diary: 'diary', 'pack-knowledge': 'knowledge', session: 'discussion',
  thread: 'discussion', discussion: 'discussion',
} as const;
type Storage = Awaited<ReturnType<typeof openMemoryStorage>>;
type Library = Pick<OwnedLibraryCatalog, 'getSavedManifest' | 'register' | 'rebuildOwnedCollection' | 'runProjectRebuild'>;

function collectionIdFor(projectPath: string) {
  const slug = basename(projectPath).toLowerCase().replace(/[^a-z0-9-]/g, '-');
  const name = /^[a-z]/u.test(slug) ? slug : 'p' + slug;
  return 'project:' + name + '-' + createHash('sha256').update(resolve(projectPath)).digest('hex').slice(0, 8);
}

async function gitCoordinate(projectPath: string, args: string[], signal: AbortSignal) {
  try {
    return (await git('git', ['rev-parse', ...args], { cwd: projectPath, encoding: 'utf8', signal, timeout: 5_000 })).stdout.trim();
  } catch {
    signal.throwIfAborted();
    return '';
  }
}

export function createProjectBootstrap({
  storage, activeClaims, rebuildHome, catalog, schedules,
}: {
  storage: Storage;
  activeClaims: Set<string>;
  rebuildHome: (current: () => Promise<void>) => Promise<{ docsIndexed: number; docsSkipped: number }>;
  catalog: Library;
  schedules?: ModulePluginHostShape['schedules'];
}) {
  const project = storage.data.projectIndex;
  const jobs = new Map<string, { owner: string; progress: ProjectBootstrapProgress[] }>();
  if (!project?.homeProjectPath) return undefined;
  const { ownerUserId, homeProjectPath } = project;

  async function rebuildExternal(projectPath: string, current: () => Promise<void>) {
    const collectionId = collectionIdFor(projectPath);
    const result = await storage.runWrite(async () => {
      await current();
      const saved = catalog.getSavedManifest(collectionId);
      if (saved) {
        if (!saved.ownerUserId) throw new Error('project_collection_owner_unbound');
        if (saved.ownerUserId !== ownerUserId) throw new Error('project_collection_owner_mismatch');
        if (relative(saved.root, projectPath) !== '') throw new Error('project_collection_source_mismatch');
        if (saved.status === 'archived') throw new Error('project_collection_archived');
      } else {
        const registration = await catalog.register(ownerUserId, {
          id: collectionId, kind: 'project', name: collectionId.slice('project:'.length),
          displayName: basename(projectPath), root: projectPath, sensitivity: 'private', scannerLevel: 'auto',
        }, current, { authorityCeiling: 'candidate', requireOwnerApproval: false });
        if (!('manifest' in registration)) throw new Error(registration.error);
      }
      return catalog.rebuildOwnedCollection(ownerUserId, collectionId, false, current, schedules !== undefined);
    });
    if ('status' in result) throw new Error(result.error);
    if (result.blocked) throw new Error(`Collection ${collectionId} blocked: ${result.secretFindings.length} secret(s) detected — purged`);
    return result.indexed + result.skipped;
  }

  function summarizeHome(summary: ProjectBootstrapSummary, indexed: number) {
    const docs = 'FROM evidence_docs WHERE source_path NOT LIKE \'archive/%\'';
    const tiers = storage.db.prepare<[], { key: string; count: number }>(
      'SELECT provenance_tier AS key, COUNT(*) AS count ' + docs + ' AND provenance_tier IS NOT NULL GROUP BY provenance_tier',
    ).all();
    if (tiers.length) summary.tierCoverage = Object.fromEntries(tiers.map(({ key, count }) => [key, count]));
    const kinds = storage.db.prepare<[], { key: string; count: number }>(
      'SELECT kind AS key, COUNT(*) AS count ' + docs + ' AND kind IS NOT NULL GROUP BY kind',
    ).all();
    for (const { key, count } of kinds) {
      const kind = Object.hasOwn(typeNames, key) ? typeNames[key as keyof typeof typeNames] : 'commit';
      summary.kindCoverage[kind] = (summary.kindCoverage[kind] ?? 0) + count;
    }
    return tiers.length ? tiers.reduce((sum, { count }) => sum + count, 0) : indexed;
  }

  return async (value: unknown, actor?: PluginActionContext): Promise<ProjectBootstrapResult | ProjectBootstrapProgress[]> => {
    const action = projectBootstrapRequestSchema.parse(value);
    if (!actor || actor.catId !== 'user' || actor.userId !== ownerUserId || actor.ownerAuthProvenance !== 'strict')
      throw new Error('project_bootstrap_identity_required');
    await actor.assertCurrent();
    const { runId } = action.input;
    if (action.operation === 'index.project.bootstrap.progress') {
      const current = jobs.get(runId);
      return current?.owner === actor.userId ? [...current.progress] : [];
    }
    const begin = Date.now();
    const elapsed = () => Date.now() - begin;
    const skipped = (): ProjectBootstrapResult => ({ status: 'skipped', durationMs: elapsed(), progress: [] });
    if (jobs.has(runId)) return skipped();
    const { projectPath } = action.input;
    const progress: ProjectBootstrapProgress[] = [];
    const signal = actor.signal ?? new AbortController().signal;
    const current = () => actor.assertCurrent();
    const emit = (phase: ProjectBootstrapProgress['phase'], phaseIndex: number, docsProcessed = 0, docsTotal = 0) =>
      progress.push({ phase, phaseIndex, totalPhases: 4, docsProcessed, docsTotal, elapsedMs: elapsed() });

    let claimed = false;
    jobs.set(runId, { owner: actor.userId, progress });
    try {
      if (!isAbsolute(projectPath) || relative(projectPath, await realpath(projectPath)) !== '' ||
          !(await stat(projectPath)).isDirectory()) throw new Error('project_path_not_allowed');
      const fingerprint = await gitCoordinate(projectPath, ['HEAD'], signal);
      claimed = await dispatchProjectIndex(storage, activeClaims, current, {
        operation: 'index.project.claim', input: { projectPath, fingerprint },
      }) === true;
      if (!claimed) return skipped();

      emit('scanning', 0);
      const scan = await scanProjectBootstrap(projectPath, signal);
      emit('extracting', 1);
      const summary = await extractProjectBootstrap(projectPath, scan, signal);
      emit('indexing', 2, 0, summary.docsList.length);
      const [sourceGit, homeGit] = await Promise.all([projectPath, homeProjectPath].map(async (path) => {
        const common = await gitCoordinate(path, ['--git-common-dir'], signal);
        return common ? realpath(resolve(path, common)).catch(() => undefined) : undefined;
      }));
      const home = relative(projectPath, homeProjectPath) === '' || (sourceGit && homeGit && relative(sourceGit, homeGit) === '');
      await current();
      let docsIndexed: number;
      if (home) {
        const rebuilt = await catalog.runProjectRebuild(() => rebuildHome(current));
        await current();
        docsIndexed = summarizeHome(summary, rebuilt.docsIndexed + rebuilt.docsSkipped);
      } else {
        docsIndexed = await rebuildExternal(projectPath, current);
      }
      if (schedules) await schedules.triggerOwn({ contributionId: libraryVectorSchedule }).catch(async () => current());
      emit('summarizing', 3, docsIndexed, summary.docsList.length);
      await dispatchProjectIndex(storage, activeClaims, current, {
        operation: 'index.project.settle', input: { projectPath, status: 'ready', docsIndexed, summaryJson: JSON.stringify(summary) },
      });
      claimed = false;
      return { status: 'ready', progress, summary, docsIndexed, durationMs: elapsed() };
    } catch (error) {
      await current();
      const message = error instanceof Error ? error.message : String(error);
      if (claimed) {
        await dispatchProjectIndex(storage, activeClaims, current, {
          operation: 'index.project.settle', input: { projectPath, status: 'failed', error: message },
        });
        claimed = false;
      }
      return { status: 'failed', durationMs: elapsed(), error: message, progress };
    } finally {
      if (claimed) activeClaims.delete(projectPath);
      jobs.delete(runId);
    }
  };
}
