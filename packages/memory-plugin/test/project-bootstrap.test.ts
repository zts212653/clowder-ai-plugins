import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { projectBootstrapProgressResultSchema, projectBootstrapResultSchema } from '@clowder-ai/plugin-memory-contract/maintenance';
import type { PluginActionContext } from '@clowder-ai/plugin-sdk';
import Database from 'better-sqlite3';
import { ProjectDocumentIndex } from '../dist/indexer/ProjectDocumentIndex.js';
import { createOwnedLibraryCatalog } from '../dist/library/owned-library-catalog.js';
import { openMemoryStorage } from '../dist/open-memory-storage.js';
import { createProjectBootstrap } from '../dist/operations/project-bootstrap.js';
import { dispatchProjectIndex } from '../dist/operations/project-index-state.js';

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

test('Expedition publishes four real phases, single-writer Project/Library results, and durable private owner policy', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'clowder-project-bootstrap-'));
  const home = join(root, 'home');
  const docs = join(home, 'docs');
  const external = join(root, 'external');
  const worktree = join(root, 'worktree');
  const outside = join(root, 'not-a-workspace');
  const dataDir = join(root, 'owned');
  for (const path of [docs, external, outside, dataDir]) mkdirSync(path, { recursive: true });
  mkdirSync(join(outside, 'hidden-module'));
  writeFileSync(join(home, 'package.json'), JSON.stringify({ workspaces: ['../not-a-workspace/*'] }));
  writeFileSync(join(docs, 'README.md'), '# The canonical project\nAn actual indexed guide.\n');
  writeFileSync(join(external, 'README.md'), '# Independent workspace\nAn actual external document.\n');
  writeFileSync(join(external, '.env'), 'Test-only placeholder, never indexed.');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: home, stdio: 'pipe' });
  git('init', '--quiet');
  git('add', '--', 'docs/README.md', 'package.json');
  git('-c', 'user.name=Expedition fixture', '-c', 'user.email=expedition@localhost',
    '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Fixture repository');
  git('worktree', 'add', '--quiet', '--detach', worktree, 'HEAD');
  const ownerUserId = 'fixture-owner';
  const config = { docsRoot: docs, homeProjectPath: home, ownerUserId, displayName: 'Home project' };
  const storage = await openMemoryStorage({
    memoryDatabase: { canonicalPath: ':memory:', storageFormat: 1, installPrivateSqlite: true },
    memoryData: { dataDir: root, eventDbPath: ':memory:', projectIndex: config },
  } as Parameters<typeof openMemoryStorage>[0], dataDir);
  const { db } = storage;
  const documents = new ProjectDocumentIndex(storage, config);
  t.after(async () => {
    await documents.close();
    await storage.close();
    rmSync(root, { recursive: true, force: true });
  });
  const catalog = createOwnedLibraryCatalog(storage, { projectDisplayName: 'Home project' });
  assert.ok(catalog);
  const activeClaims = new Set<string>();
  let entered = gate();
  let release = gate();
  const caller: PluginActionContext = {
    catId: 'user', userId: ownerUserId, threadId: 'default', invocationId: 'fixture',
    ownerAuthProvenance: 'strict', async assertCurrent() {},
  };
  const dispatch = createProjectBootstrap({
    storage, activeClaims, catalog,
    async rebuildHome(current) {
      entered.resolve();
      await release.promise;
      await current();
      return documents.rebuild(false, current);
    },
  });
  assert.ok(dispatch);
  const homeRun = randomUUID();
  const start = (projectPath: string, runId: string, actor = caller) =>
    dispatch({ operation: 'index.project.bootstrap', input: { projectPath, runId } }, actor);
  const progress = async (runId: string, actor = caller) =>
    projectBootstrapProgressResultSchema.parse(await dispatch({
      operation: 'index.project.bootstrap.progress', input: { runId },
    }, actor));
  const stopped = new AbortController();
  const interrupted = assert.rejects(start(home, homeRun, {
    ...caller, signal: stopped.signal,
    async assertCurrent() { stopped.signal.throwIfAborted(); },
  }), /activation stopped/);
  await entered.promise;
  await assert.rejects(progress(homeRun, { ...caller, userId: 'foreign-owner' }), /identity_required/);
  assert.equal(projectBootstrapResultSchema.parse(await start(home, randomUUID())).status, 'skipped');
  stopped.abort(new Error('activation stopped'));
  release.resolve();
  await interrupted;
  assert.deepEqual(await progress(homeRun), []);
  const interruptedState = await dispatchProjectIndex(storage, activeClaims, caller.assertCurrent, {
    operation: 'index.project.read', input: { projectPath: home },
  });
  assert.ok(interruptedState && typeof interruptedState === 'object');
  assert.equal(interruptedState.status, 'stale');
  assert.equal(db.prepare('SELECT COUNT(*) FROM evidence_docs').pluck().get(), 0);

  entered = gate();
  release = gate();
  const homeBuild = start(home, homeRun);
  await entered.promise;
  assert.deepEqual((await progress(homeRun)).map(({ phase }) => phase), ['scanning', 'extracting', 'indexing']);
  assert.equal(projectBootstrapResultSchema.parse(await start(home, randomUUID())).status, 'skipped');
  assert.deepEqual(await progress(randomUUID()), []);
  await assert.rejects(start(home, randomUUID(), { ...caller, userId: 'foreign-owner' }), /identity_required/);
  release.resolve();
  const built = projectBootstrapResultSchema.parse(await homeBuild);
  assert.equal(built.status, 'ready', built.status === 'failed' ? built.error : undefined);
  assert.deepEqual(built.progress.map(({ phase }) => phase), ['scanning', 'extracting', 'indexing', 'summarizing']);
  assert.deepEqual(built.summary.coreModules, []);
  assert.ok(built.docsIndexed > 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM evidence_docs').pluck().get(), built.docsIndexed);
  assert.equal(Object.values(built.summary.kindCoverage).reduce((total, count) => total + count, 0), built.docsIndexed);
  assert.deepEqual(await progress(homeRun), []);
  assert.equal(projectBootstrapResultSchema.parse(await start(home, randomUUID())).status, 'skipped');
  const builtWorktree = projectBootstrapResultSchema.parse(await start(worktree, randomUUID()));
  assert.equal(builtWorktree.status, 'ready', builtWorktree.status === 'failed' ? builtWorktree.error : undefined);
  assert.deepEqual(builtWorktree.summary.kindCoverage, built.summary.kindCoverage);
  assert.ok(!catalog.visible(ownerUserId, true).some(({ manifest }) => manifest.root === worktree));

  const builtExternal = projectBootstrapResultSchema.parse(await start(external, randomUUID()));
  assert.equal(builtExternal.status, 'ready', builtExternal.status === 'failed' ? builtExternal.error : undefined);
  assert.equal(builtExternal.docsIndexed, 1);
  assert.deepEqual(builtExternal.summary.docsList.map(({ path }) => path), ['README.md']);
  const manifest = catalog.visible(ownerUserId, true).find(({ manifest }) => manifest.root === external);
  assert.ok(manifest?.sqlitePath);
  assert.equal(manifest.manifest.ownerUserId, ownerUserId);
  const persisted = catalog.getSavedManifest(manifest.manifest.id);
  assert.deepEqual(persisted?.reviewPolicy, { authorityCeiling: 'candidate', requireOwnerApproval: false });
  const index = new Database(manifest.sqlitePath, { readonly: true, fileMustExist: true });
  try {
    assert.equal(index.prepare('SELECT authority FROM evidence_docs').pluck().get(), 'candidate');
  } finally {
    index.close();
  }
  const state = await dispatchProjectIndex(storage, activeClaims, caller.assertCurrent, {
    operation: 'index.project.read', input: { projectPath: external },
  });
  assert.ok(state && typeof state === 'object');
  assert.equal(state.status, 'ready');
});
