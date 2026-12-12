import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { tasteBrowseOutputSchemas, tasteWriteOutputSchemas } from '@clowder-ai/plugin-memory-contract/taste';
import { memorySqliteBinding } from '../dist/open-memory-storage.js';
import type { MemoryHostPorts } from '../src/host-port.js';
import { createTasteDispatch } from '../src/operations/taste.js';
import { createTasteWriteDispatch } from '../src/operations/taste-write.js';
import { provisionEvidence } from '../src/provision-evidence.js';
import { TasteMemoryLifecycleStore } from '../src/taste/TasteMemoryLifecycleStore.js';
import { tasteMemoryId } from '../src/taste/taste-memory-identity.js';
import { createMemoryPluginModule } from '../dist/plugin-entrypoint.js';
import { fakeKv, host, manifest, seedEvidenceDatabase } from './host-fixture.js';

test('the admitted Taste writer publishes only the approved vignette', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'taste-approved-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repository = join(root, 'project');
  const bare = join(root, 'remote.git');
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 30_000 }).trim();
  git('init', '--quiet', '--bare', '--initial-branch=main', bare);
  git('init', '--quiet', '--initial-branch=main', repository);
  const projectGit = (...args: string[]) => git('-C', repository, ...args);
  projectGit('remote', 'add', 'origin', pathToFileURL(bare).href);
  projectGit('config', 'user.name', 'Taste fixture');
  projectGit('config', 'user.email', 'taste-fixture@example.invalid');
  await mkdir(join(repository, 'docs/taste/vignettes'), { recursive: true });
  await writeFile(join(repository, 'docs/taste/index.md'), '# Taste\n');
  projectGit('add', 'docs/taste/index.md');
  projectGit('commit', '--quiet', '-m', 'Seed fixture');
  const draft = 'docs/taste/vignettes/untouched-draft.md';
  await writeFile(join(repository, draft), 'This worktree draft must stay private.\n');
  const db = join(root, 'evidence.sqlite');
  seedEvidenceDatabase(db);
  const nativeName = `${process.platform}-${process.arch}-abi${process.versions.modules}.node`;
  const nativeBinding = fileURLToPath(new URL(`../dist/native/${nativeName}`, import.meta.url));
  const historicalDb = new Database(db, { nativeBinding });
  historicalDb.exec(`
  CREATE TABLE IF NOT EXISTS taste_memory_lifecycle (
    owner_user_id TEXT NOT NULL,
    source_path TEXT NOT NULL,
    memory_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('active', 'retired', 'forgotten', 'mutating')),
    projected_revision TEXT,
    last_request_id TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (owner_user_id, source_path),
    UNIQUE (owner_user_id, memory_id)
  );
  CREATE TABLE IF NOT EXISTS taste_memory_owner_action_evidence (
    owner_user_id TEXT NOT NULL,
    source_path TEXT NOT NULL,
    memory_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('confirm_takeaway', 'correct', 'retire', 'hard_forget')),
    command_digest TEXT NOT NULL,
    expected_revision TEXT NOT NULL,
    target_revision TEXT,
    result_status TEXT,
    previous_row_exists INTEGER NOT NULL CHECK (previous_row_exists IN (0, 1)),
    previous_status TEXT,
    previous_revision TEXT,
    prepared_at TEXT NOT NULL,
    applied_at TEXT,
    PRIMARY KEY (owner_user_id, source_path, request_id)
  );
  CREATE TABLE IF NOT EXISTS taste_takeaway_candidates (
    owner_user_id TEXT NOT NULL,
    source_path TEXT NOT NULL,
    based_on_revision TEXT NOT NULL,
    candidate_revision TEXT NOT NULL,
    takeaway TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'confirmed', 'stale')),
    source_ref TEXT NOT NULL,
    created_at TEXT NOT NULL,
    decided_at TEXT,
    PRIMARY KEY (owner_user_id, source_path, candidate_revision)
  );
  `);
  historicalDb.close();

  const ports = {
    ...host(fakeKv().port, db, root),
    memoryData: { dataDir: root, eventDbPath: ':memory:', tasteProjectRoot: repository },
  };
  const active = await createMemoryPluginModule().create(manifest).start(ports);
  try {
    const descriptor = await active.actions['memory.describe']!({}) as { operations: string[] };
    assert.ok(descriptor.operations.includes('taste.approve_vignette'));
    const dispatch = active.actions['memory.dispatch']!;
    const publicationStatus = () => dispatch({ operation: 'taste.publication_status', input: {} });
    assert.equal(await publicationStatus(), 'not_published');
    projectGit('push', '--quiet', '--set-upstream', 'origin', 'main');
    assert.equal(await publicationStatus(), 'published');
    const record = {
      id: 'taste-fixture-123456', catId: 'kit', privacy: 'public', dimension: 'creative-craft',
      createdAt: 1787620000000, quote: 'Keep the source alongside the conclusion.',
      scene: 'A synthetic approved vignette.', tags: ['fixture'],
      decisionDigest: createHash('sha256').update('confirmed fixture').digest('hex'),
    };
    const call = () =>
      active.actions['memory.dispatch']!({ operation: 'taste.approve_vignette', input: record });
    const written = await call() as { path: string; slug: string };
    assert.equal(written.path, 'docs/taste/vignettes/creative-craft-fixture-123456.md');
    const remote = (...args: string[]) => git('--git-dir', bare, ...args);
    const tip = remote('rev-parse', 'main');
    assert.notEqual(tip, projectGit('rev-parse', 'HEAD'), 'the ordinary worktree was not changed');
    assert.match(remote('show', `main:${written.path}`), /Keep the source alongside the conclusion/);
    assert.ok(!remote('ls-tree', '-r', '--name-only', 'main').includes(draft));
    assert.deepEqual(await call(), written);
    assert.equal(remote('rev-parse', 'main'), tip, 'an approval retry must reuse the published commit');
    const memoryId = tasteMemoryId(written.path);
    const read = () => dispatch({ operation: 'taste.get', input: { memoryId } });
    const original = await read() as { revision: string; payload: { quotes: string[]; scene: string; when: string } };
    assert.deepEqual(original.payload.quotes, [record.quote]);
    for (const depth of ['summary', 'raw']) {
      assert.deepEqual(await dispatch({ operation: 'taste.search', input: { query: 'source conclusion', depth, limit: 1 } }), {
        type: 'memory', status: 'ready', hasMore: false,
        results: [{
          id: memoryId,
          title: record.quote,
          snippet: depth === 'raw' ? record.quote : original.payload.scene,
          displayType: '品味',
          authority: null,
          updatedAt: original.payload.when,
          destination: { kind: 'taste', id: memoryId, revision: original.revision },
          graph: null,
        }],
      });
    }
    assert.deepEqual(await dispatch({ operation: 'taste.search', input: { query: 'private untouched', depth: 'raw', limit: 1 } }),
      { type: 'memory', status: 'ready', results: [], hasMore: false });

    const candidateRevision = 'sha256:' + 'a'.repeat(64);
    const dbSeed = new Database(db, { nativeBinding });
    dbSeed.prepare(`INSERT INTO taste_takeaway_candidates
      VALUES (?, ?, ?, ?, ?, 'pending', 'historical-import', '2026-11-01T00:00:00Z', NULL)`)
      .run('fixture-owner', written.path, original.revision, candidateRevision, 'A draft takeaway.');
    dbSeed.close();
    const command = {
      action: 'confirm_takeaway', expectedRevision: original.revision, candidateRevision,
      requestId: 'taste-confirm-takeaway-fixture-0001', takeaway: 'The owner confirmed this takeaway.',
    };
    const mutate = (command: unknown, operation = 'taste.mutate') =>
      dispatch({ operation, input: { memoryId, sourcePath: written.path, command } });
    const confirmed = await mutate(command) as { status: string; receipt: { revision: string } };
    assert.equal(confirmed.status, 'applied');
    assert.match(remote('show', `main:${written.path}`), /The owner confirmed this takeaway/);
    assert.deepEqual(await mutate(command, 'taste.recover'), confirmed.receipt);
    assert.deepEqual(await mutate({ ...command, takeaway: 'changed' }), {
      status: 'rejected', error: 'idempotency_conflict',
    });
    assert.deepEqual(await mutate({
      action: 'retire', expectedRevision: original.revision, requestId: 'taste-retired-stale-fixture-0000',
    }), { status: 'rejected', error: 'stale_revision' });
    const retired = await mutate({
      action: 'retire', expectedRevision: confirmed.receipt.revision, requestId: 'taste-retired-fixture-0000000001',
    }) as { status: string; receipt: { revision: string; status: string } };
    assert.equal(retired.receipt.status, 'retired');
    assert.match(remote('show', `main:${written.path}`), /status: retired/);
    assert.ok(!remote('show', 'main:docs/taste/index.md').includes(written.slug));
    const forgotten = await mutate({
      action: 'hard_forget', expectedRevision: retired.receipt.revision, confirmed: true,
      requestId: 'taste-forget-fixture-00000000001',
    }) as { status: string; receipt: { forgetScope: { originalSource: string } } };
    assert.equal(forgotten.status, 'applied');
    assert.equal(forgotten.receipt.forgetScope.originalSource, 'preserved');
    assert.equal(await read(), null);
    assert.ok(!remote('ls-tree', '-r', '--name-only', 'main').includes(written.path));
    assert.match(remote('show', `${tip}:${written.path}`), /Keep the source alongside the conclusion/);
  } finally {
    await active.stop?.({ reason: 'test' });
  }
});

test('only a confirmed owner can correct private Taste in a non-Git workspace', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'taste-owner-local-'));
  const project = join(root, 'project');
  const privateRoot = join(root, 'store');
  const privatePath = 'private/taste/owner-note.md';
  const memoryId = tasteMemoryId(privatePath);
  const db = new Database(':memory:', { nativeBinding: memorySqliteBinding() });
  t.after(async () => {
    db.close();
    await rm(root, { recursive: true, force: true });
  });
  provisionEvidence(db);
  await mkdir(project);
  await mkdir(join(privateRoot, 'private/taste'), { recursive: true });
  await writeFile(join(privateRoot, privatePath), [
    '---', 'when: 2026-11-11', 'quotes: ["Approved sample"]', 'scene: "Original scene"',
    'tags: ["proof"]', 'privacy: sensitive', '---', '',
  ].join('\n'));
  let privateOwnerAccess = true;
  const source: MemoryHostPorts['memorySource'] = {
    caller: async () => ({ userId: 'owner', viewer: { type: 'user' }, privateOwnerAccess, threadId: 'main', invocationId: 'edit' }),
    assertCurrent: async () => {},
    canReadThread: async () => false,
    readMessage: async () => null,
    currentTrigger: async () => ({ status: 'ordinary' }),
  };
  const storage = { db, runWrite: async <T>(work: () => T | Promise<T>) => work() };
  const read = createTasteDispatch(db, project, source, privateRoot);
  const get = async () => tasteBrowseOutputSchemas['taste.get'].parse(await read({ operation: 'taste.get', input: { memoryId } }));
  const original = await get();
  assert.ok(original);
  const command = {
    action: 'correct' as const, requestId: 'taste-private-correct-request-0001',
    expectedRevision: original.revision, patch: { scene: 'Corrected local scene' },
  };
  const request = { operation: 'taste.owner_action', input: { memoryId, command } };
  const writer = createTasteWriteDispatch(storage, project, source, { privateRoot });
  assert.deepEqual(await writer.dispatch(request), { error: 'not_available' });
  privateOwnerAccess = false;
  assert.deepEqual(await writer.dispatch(request, true), { error: 'not_available' });
  privateOwnerAccess = true;
  const receipt = tasteWriteOutputSchemas['taste.owner_action'].parse(await writer.dispatch(request, true));
  assert.ok('outcome' in receipt && receipt.outcome === 'applied');
  assert.notEqual(receipt.revision, original.revision);
  const corrected = await get();
  assert.equal(corrected?.revision, receipt.revision);
  assert.equal(corrected?.payload.scene, command.patch.scene);
  const results = tasteBrowseOutputSchemas['taste.search'].parse(await read({
    operation: 'taste.search', input: { query: 'Corrected', depth: 'summary', limit: 1 },
  }));
  assert.deepEqual(results.results[0]?.destination, { kind: 'taste', id: memoryId, revision: receipt.revision });
  assert.deepEqual(await writer.dispatch(request, true), { ...receipt, outcome: 'replayed' });
  assert.deepEqual(await writer.dispatch({
    ...request, input: { memoryId, command: { ...command, requestId: command.requestId + '-stale' } },
  }, true), { error: 'stale_revision' });

  // Even a prior receipt must not grant access outside its original store or authorize public Git work.
  privateOwnerAccess = false;
  assert.deepEqual(await writer.dispatch(request, true), { error: 'not_available' });
  privateOwnerAccess = true;
  assert.deepEqual(await createTasteWriteDispatch(storage, project, source).dispatch(request, true), { error: 'not_available' });
  const sourcePath = 'docs/taste/vignettes/shared.md';
  const published = { ownerUserId: 'owner', sourcePath, memoryId: tasteMemoryId(sourcePath), command };
  const store = new TasteMemoryLifecycleStore(db);
  store.prepareAction({ ...published, currentStatus: 'active', currentRevision: original.revision });
  store.completeAction({ ...published, resultStatus: 'active', resultRevision: corrected!.revision });
  assert.deepEqual(await writer.dispatch({ ...request, input: { memoryId: published.memoryId, command } }, true),
    { error: 'not_available' });
});
