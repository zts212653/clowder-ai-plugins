import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import type { PluginActionContext } from '@clowder-ai/plugin-sdk';
import type { MemoryHostPorts } from '../src/host-port.js';
import { createTasteWriteDispatch } from '../dist/operations/taste-write.js';
import { CanonicalTasteMemoryCueSource } from '../dist/cue/sources/TasteMemoryCueSource.js';
import { PublishedDocumentSource } from '../dist/indexer/PublishedDocumentSource.js';
import { openMemoryStorage } from '../dist/open-memory-storage.js';
import { TasteMemoryProjectionWriter } from '../dist/taste/TasteMemoryProjectionWriter.js';
import { TasteMemoryReader } from '../dist/taste/TasteMemoryReader.js';
import { FileTasteRepository } from '../dist/taste/TasteRepository.js';
import { tasteMemoryId } from '../dist/taste/taste-memory-identity.js';
import { createVignetteWriter, deriveSlug, formatVignette } from '../dist/taste/writeVignette.js';
import { createMemoryPluginModule } from '../dist/plugin-entrypoint.js';
import { fakeKv, host, manifest } from './host-fixture.js';

const owner = 'fixture-owner';

function confirmedBrowserActor(userId = owner): PluginActionContext & { browserAuthority: 'confirmed' } {
  return {
    userId,
    catId: 'user',
    threadId: 'thread-1',
    invocationId: 'inv-owner-action',
    browserAuthority: 'confirmed',
    async assertCurrent() {},
  };
}

function sampleVignette(overrides: Partial<{
  when: string;
  quote: string;
  scene: string;
  tags: string[];
  dimension: string;
  privacy: 'public' | 'sensitive';
  catId: string;
  proposalId: string;
}> = {}) {
  return [
    '---',
    `when: ${overrides.when ?? '2026-12-10'}`,
    `quotes: [${JSON.stringify(overrides.quote ?? 'Prefer concise factual summaries.')}]`,
    `scene: ${JSON.stringify(overrides.scene ?? 'Reviewing status reports in chat.')}`,
    `tags: [${(overrides.tags ?? ['concise']).map((tag) => JSON.stringify(tag)).join(', ')}]`,
    `dimension: ${overrides.dimension ?? 'authentic-expression'}`,
    `privacy: ${overrides.privacy ?? 'public'}`,
    `catId: ${overrides.catId ?? 'neo'}`,
    `proposalId: ${overrides.proposalId ?? 'seed-000001'}`,
    '---',
    '',
  ].join('\n');
}

test('installPrivateSqlite persists regular and private preferences locally without Git or tasteProjectRoot', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'taste-local-nogit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataPath = join(root, 'plugin-data');
  const nonGitDir = join(root, 'no-git-release');
  await mkdir(nonGitDir, { recursive: true });
  const legacyEvidence = join(root, 'missing-evidence.sqlite');

  const createPorts = (tasteProjectRoot?: string) => {
    const base = host(fakeKv().port, legacyEvidence, root) as ReturnType<typeof host> &
      Pick<MemoryHostPorts, 'memorySource'>;
    return {
      ...base,
      dataPath,
      memoryDatabase: {
        canonicalPath: legacyEvidence,
        storageFormat: 1 as const,
        installPrivateSqlite: true as const,
      },
      memoryData: {
        dataDir: root,
        eventDbPath: ':memory:',
        tasteOwnerUserId: owner,
        ...(tasteProjectRoot ? { tasteProjectRoot } : {}),
      },
      memorySource: {
        ...base.memorySource,
        async caller() {
          return {
            userId: owner,
            viewer: { type: 'user' as const },
            threadId: 'thread-1',
            invocationId: 'inv-1',
            privateOwnerAccess: true,
          };
        },
      },
      threads: {
        ...base.threads,
        async get() { return null; },
        async list() { return []; },
        async readMessages() { return []; },
        async invocationBinding() { return { kind: 'unverified' as const }; },
      },
      messaging: {
        ...base.messaging,
        async get() { return null; },
        async send() { return { messageId: 'm1', threadId: 'thread-1' }; },
        async subscribe() {},
        async unsubscribe() {},
      },
    };
  };

  // 1. Non-Git directory (packaged release)
  const active = await createMemoryPluginModule().create(manifest).start(createPorts(nonGitDir));
  const publicDigest = createHash('sha256').update('confirmed-public').digest('hex');
  const publicRecord = {
    id: 'taste-local-pub001',
    catId: 'neo',
    privacy: 'public' as const,
    dimension: 'cognitive-honesty' as const,
    createdAt: 1796990000000,
    quote: 'Verify live facts before reporting status.',
    scene: 'Checking GitHub PR checks before summarizing progress.',
    tags: ['honesty'],
    decisionDigest: publicDigest,
  };
  const privateRecord = {
    id: 'taste-local-prv001',
    catId: 'neo',
    privacy: 'sensitive' as const,
    dimension: 'relationship-stance' as const,
    createdAt: 1796990001000,
    quote: 'Keep personal reminders quiet in group rooms.',
    scene: 'Coordinating private reminders.',
    tags: ['privacy'],
  };

  let publicMemoryId = '';
  let privateMemoryId = '';
  try {
    const dispatch = active.actions['memory.dispatch']!;
    assert.equal(await dispatch({ operation: 'taste.publication_status', input: {} }), 'published');

    const writtenPublic = await dispatch({
      operation: 'taste.approve_vignette',
      input: publicRecord,
    }) as { slug: string; path: string };
    assert.equal(writtenPublic.path, 'docs/taste/vignettes/cognitive-honesty-honesty-pub001.md');
    assert.ok(existsSync(join(dataPath, writtenPublic.path)), 'regular preference stored in plugin dataPath');
    assert.ok(existsSync(join(dataPath, 'docs/taste/index.md')), 'local taste index materialized');
    // Idempotent retry
    assert.deepEqual(
      await dispatch({ operation: 'taste.approve_vignette', input: publicRecord }),
      writtenPublic,
    );

    const writtenPrivate = await dispatch({
      operation: 'taste.approve_vignette',
      input: privateRecord,
    }) as { slug: string; path: string };
    assert.equal(writtenPrivate.path, 'private/taste/relationship-stance-privacy-prv001.md');

    publicMemoryId = tasteMemoryId(writtenPublic.path);
    privateMemoryId = tasteMemoryId(writtenPrivate.path);

    const view = await dispatch({ operation: 'taste.view.list', input: {} }) as {
      publicationStatus: string;
      entries: Array<{ id: string; revision: string; visibility: string; status: string; scene: string }>;
    };
    assert.equal(view.publicationStatus, 'published');
    assert.deepEqual(
      new Set(view.entries.map((entry) => entry.id)),
      new Set([publicMemoryId, privateMemoryId]),
    );

    const pubEntry = view.entries.find((entry) => entry.id === publicMemoryId)!;
    const prvEntry = view.entries.find((entry) => entry.id === privateMemoryId)!;

    // Owner actions must work on BOTH regular and private preferences in non-Git environments
    const correctedPub = await dispatch(
      {
        operation: 'taste.owner_action',
        input: {
          memoryId: publicMemoryId,
          command: {
            action: 'correct',
            requestId: 'req-correct-pub-0000000000000001',
            expectedRevision: pubEntry.revision,
            patch: { scene: 'Always verify live checks before summarizing.' },
          },
        },
      },
      confirmedBrowserActor(),
    ) as { outcome: string; revision: string; status: string };
    assert.equal(correctedPub.outcome, 'applied');
    assert.equal(correctedPub.status, 'active');

    const retiredPrv = await dispatch(
      {
        operation: 'taste.owner_action',
        input: {
          memoryId: privateMemoryId,
          command: {
            action: 'retire',
            requestId: 'req-retire-prv-00000000000000001',
            expectedRevision: prvEntry.revision,
          },
        },
      },
      confirmedBrowserActor(),
    ) as { outcome: string; revision: string; status: string };
    assert.equal(retiredPrv.outcome, 'applied');
    assert.equal(retiredPrv.status, 'retired');

    const forgottenPrv = await dispatch(
      {
        operation: 'taste.owner_action',
        input: {
          memoryId: privateMemoryId,
          command: {
            action: 'hard_forget',
            requestId: 'req-forget-prv-00000000000000001',
            expectedRevision: retiredPrv.revision,
            confirmed: true,
          },
        },
      },
      confirmedBrowserActor(),
    ) as { outcome: string; action: string };
    assert.equal(forgottenPrv.outcome, 'applied');
    assert.equal(forgottenPrv.action, 'hard_forget');
  } finally {
    await active.stop?.({ reason: 'test-restart' });
  }

  // 2. Restart with tasteProjectRoot completely omitted: persisted local preference remains visible & editable
  const restarted = await createMemoryPluginModule().create(manifest).start(createPorts(undefined));
  try {
    const descriptor = await restarted.actions['memory.describe']!({}) as { operations: string[] };
    assert.ok(descriptor.operations.includes('taste.view.list'));
    assert.ok(descriptor.operations.includes('taste.approve_vignette'));
    assert.ok(descriptor.operations.includes('taste.owner_action'));

    const dispatch = restarted.actions['memory.dispatch']!;
    const view = await dispatch({ operation: 'taste.view.list', input: {} }) as {
      publicationStatus: string;
      entries: Array<{ id: string; scene: string }>;
    };
    assert.equal(view.publicationStatus, 'published');
    assert.equal(view.entries.length, 1);
    assert.equal(view.entries[0]?.id, publicMemoryId);
    assert.equal(view.entries[0]?.scene, 'Always verify live checks before summarizing.');

    const search = await dispatch({
      operation: 'taste.search',
      input: { query: 'live checks', depth: 'summary', limit: 5 },
    }) as { results: Array<{ id: string }> };
    assert.deepEqual(search.results.map((row) => row.id), [publicMemoryId]);
  } finally {
    await restarted.stop?.({ reason: 'test-end' });
  }
});

test('next branch with read-only origin/main merges Git snapshot with local preferences, overrides, tombstones, and cues', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'taste-local-readonly-git-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bare = join(root, 'remote.git');
  const checkout = join(root, 'checkout');
  const dataPath = join(root, 'plugin-data');
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 30_000 }).trim();

  git('init', '--quiet', '--bare', '--initial-branch=main', bare);
  git('init', '--quiet', '--initial-branch=main', checkout);
  const repoGit = (...args: string[]) => git('-C', checkout, ...args);
  repoGit('remote', 'add', 'origin', pathToFileURL(bare).href);
  repoGit('config', 'user.name', 'Seed');
  repoGit('config', 'user.email', 'seed@example.invalid');
  repoGit('config', 'commit.gpgsign', 'false');

  const seedPath = 'docs/taste/vignettes/authentic-expression-concise-seed01.md';
  await mkdir(join(checkout, 'docs/taste/vignettes'), { recursive: true });
  await writeFile(
    join(checkout, seedPath),
    sampleVignette({
      quote: 'Keep status reports concise.',
      scene: 'Upstream published baseline.',
      tags: ['concise'],
      dimension: 'authentic-expression',
      proposalId: 'seed01',
    }),
  );
  repoGit('add', seedPath);
  repoGit('commit', '--quiet', '-m', 'Seed published taste');
  repoGit('push', '--quiet', 'origin', 'main');
  // Switch to `next` and delete local `main` so there is NO refs/heads/main worktree!
  repoGit('checkout', '--quiet', '-b', 'next');
  repoGit('branch', '-D', 'main');
  // Point origin to an unwritable/missing URL so any accidental git push would fail!
  repoGit('remote', 'set-url', 'origin', pathToFileURL(join(root, 'unwritable-origin.git')).href);
  // Dirty uncommitted worktree draft MUST remain hidden
  await writeFile(
    join(checkout, 'docs/taste/vignettes/authentic-expression-dirty-draft1.md'),
    sampleVignette({
      quote: 'Uncommitted worktree draft must stay hidden.',
      scene: 'Dirty checkout draft.',
      tags: ['dirty'],
      proposalId: 'draft1',
    }),
  );

  const legacyEvidence = join(root, 'missing-evidence.sqlite');
  const base = host(fakeKv().port, legacyEvidence, root) as ReturnType<typeof host> &
    Pick<MemoryHostPorts, 'memorySource'>;
  const ports = {
    ...base,
    dataPath,
    memoryDatabase: {
      canonicalPath: legacyEvidence,
      storageFormat: 1 as const,
      installPrivateSqlite: true as const,
    },
    memoryData: {
      dataDir: root,
      eventDbPath: ':memory:',
      tasteProjectRoot: checkout,
      tasteOwnerUserId: owner,
    },
    memorySource: {
      ...base.memorySource,
      async caller() {
        return {
          userId: owner,
          viewer: { type: 'user' as const },
          threadId: 'thread-next',
          invocationId: 'inv-next',
          privateOwnerAccess: true,
        };
      },
    },
    threads: {
      ...base.threads,
      async get() { return null; },
      async list() { return []; },
      async readMessages() { return []; },
      async invocationBinding() { return { kind: 'unverified' as const }; },
    },
    messaging: {
      ...base.messaging,
      async get() { return null; },
      async send() { return { messageId: 'm1', threadId: 'thread-next' }; },
      async subscribe() {},
      async unsubscribe() {},
    },
  };
  const active = await createMemoryPluginModule().create(manifest).start(ports);

  try {
    const dispatch = active.actions['memory.dispatch']!;
    const seedId = tasteMemoryId(seedPath);

    // 1. Seed from origin/main is visible; dirty draft is NOT visible
    const initial = await dispatch({ operation: 'taste.view.list', input: {} }) as {
      publicationStatus: string;
      entries: Array<{ id: string; revision: string; scene: string }>;
    };
    assert.equal(initial.publicationStatus, 'published');
    assert.deepEqual(initial.entries.map((entry) => entry.id), [seedId]);
    assert.equal(initial.entries[0]?.scene, 'Upstream published baseline.');

    // 2. Approving a new regular preference writes locally without git push
    const localWritten = await dispatch({
      operation: 'taste.approve_vignette',
      input: {
        id: 'taste-next-new002',
        catId: 'neo',
        privacy: 'public',
        dimension: 'cognitive-honesty',
        createdAt: 1796991000000,
        quote: 'Distinguish verified facts from assumptions.',
        scene: 'Debugging plugin storage on next branch.',
        tags: ['facts'],
        decisionDigest: createHash('sha256').update('confirmed-next').digest('hex'),
      },
    }) as { slug: string; path: string };
    const newId = tasteMemoryId(localWritten.path);

    const afterAdd = await dispatch({ operation: 'taste.view.list', input: {} }) as {
      entries: Array<{ id: string; revision: string; scene: string }>;
    };
    assert.deepEqual(new Set(afterAdd.entries.map((entry) => entry.id)), new Set([seedId, newId]));

    // 3. TasteMemoryCueSource resolves BOTH seed and local vignette on `next` (no refs/heads/main worktree!)
    const cueRepo = new FileTasteRepository(checkout, dataPath, dataPath);
    const cueSource = new CanonicalTasteMemoryCueSource(cueRepo, owner);
    const resolved = await cueSource.resolve({
      ownerUserId: owner,
      stage: 'review',
      selectedSkill: 'co-creation-docs',
      featureId: 'F2411',
    });
    assert.ok(resolved);
    assert.deepEqual(resolved.dimensions, ['authentic-expression', 'cognitive-honesty']);
    const cueRead = await cueSource.read({
      ownerUserId: owner,
      anchor: `taste-dimensions:${resolved.dimensions.join(',')}`,
      expectedRevision: resolved.revision,
    });
    assert.equal(cueRead.status, 'ok');

    // 4. Editing the read-only Git seed writes a local override without pushing
    const seedRevision = initial.entries[0]!.revision;
    const editedSeed = await dispatch(
      {
        operation: 'taste.owner_action',
        input: {
          memoryId: seedId,
          command: {
            action: 'correct',
            requestId: 'req-override-seed-00000000000001',
            expectedRevision: seedRevision,
            patch: { scene: 'Locally refined baseline.' },
          },
        },
      },
      confirmedBrowserActor(),
    ) as { outcome: string; revision: string };
    assert.equal(editedSeed.outcome, 'applied');

    const afterEdit = await dispatch({ operation: 'taste.view.detail', input: { memoryId: seedId } }) as {
      scene: string;
      revision: string;
    };
    assert.equal(afterEdit.scene, 'Locally refined baseline.');
    assert.equal(afterEdit.revision, editedSeed.revision);

    // 5. PublishedDocumentSource indexes local regular preference & local override
    const docSource = new PublishedDocumentSource(checkout, {
      ownerUserId: owner,
      localTasteRoot: dataPath,
    });
    const docSnapBeforeForget = await docSource.snapshot();
    assert.ok(docSnapBeforeForget.files.has(localWritten.path.slice('docs/'.length)));
    assert.match((await docSnapBeforeForget.read(seedPath.slice('docs/'.length))) ?? '', /Locally refined baseline/);

    // 6. Hard-forgetting the Git seed writes a local tombstone and prevents resurrection from origin/main
    const forgottenSeed = await dispatch(
      {
        operation: 'taste.owner_action',
        input: {
          memoryId: seedId,
          command: {
            action: 'hard_forget',
            requestId: 'req-forget-seed-0000000000000001',
            expectedRevision: editedSeed.revision,
            confirmed: true,
          },
        },
      },
      confirmedBrowserActor(),
    ) as { outcome: string; action: string };
    assert.equal(forgottenSeed.outcome, 'applied');
    assert.equal(forgottenSeed.action, 'hard_forget');

    const afterForget = await dispatch({ operation: 'taste.view.list', input: {} }) as {
      entries: Array<{ id: string }>;
    };
    assert.deepEqual(afterForget.entries.map((entry) => entry.id), [newId]);
    assert.equal(await dispatch({ operation: 'taste.get', input: { memoryId: seedId } }), null);

    // Cue source and PublishedDocumentSource also honor the local tombstone
    const resolvedAfterForget = await cueSource.resolve({
      ownerUserId: owner,
      stage: 'review',
      selectedSkill: 'co-creation-docs',
      featureId: 'F2411',
    });
    assert.deepEqual(resolvedAfterForget?.dimensions, ['cognitive-honesty']);

    const docSnapAfterForget = await docSource.snapshot();
    assert.equal(docSnapAfterForget.files.has(seedPath.slice('docs/'.length)), false);
    assert.equal(docSnapAfterForget.files.has(localWritten.path.slice('docs/'.length)), true);
  } finally {
    await active.stop?.({ reason: 'test-end' });
  }
});

test('taste.owner_action allows managing private vignettes in non-Git environments even without localPublicRoot', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'taste-private-nogit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const nonGitProject = join(root, 'plain-dir');
  const privateRoot = join(root, 'private-data');
  await mkdir(nonGitProject, { recursive: true });
  await mkdir(join(privateRoot, 'private/taste'), { recursive: true });

  const privatePath = 'private/taste/relationship-stance-quiet-prv999.md';
  const content = sampleVignette({
    privacy: 'sensitive',
    quote: 'Private preference in non-Git dir.',
    scene: 'Original private scene.',
    tags: ['quiet'],
    dimension: 'relationship-stance',
    proposalId: 'prv999',
  });
  await writeFile(join(privateRoot, privatePath), content);

  const dbPath = join(root, 'evidence.sqlite');
  const baseHost = host(fakeKv().port, dbPath, root) as ReturnType<typeof host> &
    Pick<MemoryHostPorts, 'memorySource'>;
  const storage = await openMemoryStorage({
    memoryDatabase: { canonicalPath: dbPath, storageFormat: 1, allowProvision: true },
    memoryData: { dataDir: root, eventDbPath: ':memory:' },
    memorySource: baseHost.memorySource,
  });
  t.after(() => storage.close());

  const writer = createTasteWriteDispatch(
    storage,
    nonGitProject,
    {
      ...baseHost.memorySource,
      async caller() {
        return {
          userId: owner,
          viewer: { type: 'user' as const },
          threadId: 'thread-1',
          invocationId: 'inv-1',
          privateOwnerAccess: true,
        };
      },
    },
    { privateRoot },
  );

  const memoryId = tasteMemoryId(privatePath);
  const revision = `sha256:${createHash('sha256').update(content).digest('hex')}`;
  const result = await writer.dispatch(
    {
      operation: 'taste.owner_action',
      input: {
        memoryId,
        command: {
          action: 'correct',
          requestId: 'req-private-nogit-00000000000001',
          expectedRevision: revision,
          patch: { scene: 'Updated private scene without Git.' },
        },
      },
    },
    true,
  ) as { outcome?: string; status?: string; error?: string };

  assert.equal(result.outcome, 'applied');
  assert.equal(result.status, 'active');

  // Legacy Git-only public path still returns not_available in non-Git mode when localPublicRoot is unset
  const publicMissing = await writer.dispatch(
    {
      operation: 'taste.owner_action',
      input: {
        memoryId: tasteMemoryId('docs/taste/vignettes/missing-000001.md'),
        command: {
          action: 'retire',
          requestId: 'req-public-nogit-000000000000001',
          expectedRevision: revision,
        },
      },
    },
    true,
  );
  assert.deepEqual(publicMissing, { error: 'not_available' });
});

test('end-to-end taste.propose -> approve -> view.list -> view.source works without Git and rejects conflicting local rewrites', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'taste-local-e2e-proposal-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataPath = join(root, 'plugin-data');
  const legacyEvidence = join(root, 'missing-evidence.sqlite');
  const threadId = 'thread-e2e-taste';
  const sourceMessageId = 'msg-origin-1';
  const cardMessageId = 'msg-card-1';
  const messages = new Map([
    [
      sourceMessageId,
      {
        id: sourceMessageId,
        threadId,
        userId: owner,
        catId: null,
        content: 'I prefer local-first storage for personal preferences.',
        mentions: [],
        timestamp: 1796992000000,
        sourceRevision: 'rev-1',
        from: { kind: 'user' as const, userId: owner },
      },
    ],
  ]);

  const base = host(fakeKv().port, legacyEvidence, root) as ReturnType<typeof host> &
    Pick<MemoryHostPorts, 'memorySource'>;
  const ports = {
    ...base,
    dataPath,
    memoryDatabase: {
      canonicalPath: legacyEvidence,
      storageFormat: 1 as const,
      installPrivateSqlite: true as const,
    },
    memoryData: {
      dataDir: root,
      eventDbPath: ':memory:',
      tasteOwnerUserId: owner,
    },
    memorySource: {
      ...base.memorySource,
      async caller() {
        return {
          userId: owner,
          viewer: { type: 'user' as const },
          threadId,
          invocationId: 'inv-e2e',
          privateOwnerAccess: true,
        };
      },
    },
    threads: {
      ...base.threads,
      async get(id: string) {
        if (id !== threadId) return null;
        return {
          id,
          createdBy: owner,
          deepLinkUrl: `/thread/${id}`,
          title: 'Memory Taste E2E Thread',
          preferredCats: [],
          featureRefs: [],
          createdAt: 1796991000000,
          lastActiveAt: 1796992000000,
        };
      },
      async list() { return []; },
      async readMessages() { return []; },
      async invocationBinding() { return { kind: 'unverified' as const }; },
    },
    messaging: {
      ...base.messaging,
      async get(id: string) {
        return messages.get(id) ?? null;
      },
      async findSent() { return null; },
      async send() {
        messages.set(cardMessageId, {
          id: cardMessageId,
          threadId,
          userId: owner,
          catId: null,
          content: '提议捕捉品味信号',
          mentions: [],
          timestamp: 1796992001000,
          sourceRevision: 'rev-card',
          from: { kind: 'user' as const, userId: owner },
        });
        return { messageId: cardMessageId, threadId };
      },
      async subscribe() {},
      async unsubscribe() {},
    },
  };

  const active = await createMemoryPluginModule().create(manifest).start(ports);
  try {
    const dispatch = active.actions['memory.dispatch']!;
    const proposed = await dispatch(
      {
        operation: 'taste.propose',
        input: {
          scene: 'Saving a regular preference in a non-Git release.',
          quote: 'I prefer local-first storage for personal preferences.',
          tags: ['local-first'],
          dimension: 'system-philosophy',
          privacy: 'public',
          clientRequestId: 'e2e-taste-local-first-proposal',
        },
      },
      {
        userId: owner,
        threadId,
        invocationId: 'inv-propose',
        catId: 'neo',
        originTriggerMessageId: sourceMessageId,
        async assertCurrent() {},
      },
    ) as { proposalId: string; status: string };
    assert.equal(proposed.status, 'pending');

    const preview = await dispatch(
      { operation: 'taste.proposal.preview', input: { proposalId: proposed.proposalId } },
      confirmedBrowserActor(),
    ) as { digest: string };
    assert.match(preview.digest, /^[a-f0-9]{64}$/);

    const approved = await dispatch(
      {
        operation: 'taste.proposal.decide',
        input: {
          proposalId: proposed.proposalId,
          action: 'approve',
          decidedAt: 1796992005000,
          decisionDigest: preview.digest,
        },
      },
      confirmedBrowserActor(),
    ) as { status: string; vignettePath: string };
    assert.equal(approved.status, 'approved');
    assert.match(approved.vignettePath, /^docs\/taste\/vignettes\/system-philosophy-local-first-.*\.md$/);

    const list = await dispatch({ operation: 'taste.view.list', input: {} }) as {
      publicationStatus: string;
      entries: Array<{ id: string; revision: string; approval: { status: string; href?: string } }>;
    };
    assert.equal(list.publicationStatus, 'published');
    assert.equal(list.entries.length, 1);
    const entry = list.entries[0]!;
    assert.equal(entry.id, tasteMemoryId(approved.vignettePath));
    assert.equal(entry.approval.status, 'approved');
    assert.ok(entry.approval.href?.includes(cardMessageId));

    const source = await dispatch({
      operation: 'taste.view.source',
      input: { memoryId: entry.id, revision: entry.revision },
    }) as { status: string; canOpen: boolean; threadId: string; messageId: string };
    assert.equal(source.status, 'ready');
    assert.equal(source.canOpen, true);
    assert.equal(source.threadId, threadId);
    assert.equal(source.messageId, sourceMessageId);

    // Conflicting write against an already written local vignette slug must fail cleanly
    const conflict = await dispatch({
      operation: 'taste.approve_vignette',
      input: {
        id: proposed.proposalId,
        catId: 'neo',
        privacy: 'public',
        dimension: 'system-philosophy',
        createdAt: 1796992000000,
        quote: 'Different quote attempting to overwrite the same slug.',
        scene: 'Conflicting scene.',
        tags: ['local-first'],
        decisionDigest: preview.digest,
      },
    });
    assert.deepEqual(conflict, { error: 'write_failed' });
  } finally {
    await active.stop?.({ reason: 'test-end' });
  }
});

test('local public and sensitive writes enforce final authority fence after async reads with zero side effects on revoke', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'taste-local-fence-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataPath = join(root, 'plugin-data');
  await mkdir(dataPath, { recursive: true });

  // 1. Direct createVignetteWriter (public): binding revoked during publishedSnapshot -> zero file, zero index
  let activeBinding = true;
  let fenceCalls = 0;
  const pubProposal = {
    id: 'taste-fence-pub001',
    catId: 'neo',
    privacy: 'public' as const,
    dimension: 'cognitive-honesty' as const,
    createdAt: 1796993000000,
    quote: 'Must not materialize after revocation.',
    scene: 'Checking write fence after async snapshot read.',
    tags: ['fence'],
    decisionDigest: 'b'.repeat(64),
  };
  const fencedRepo = {
    localPublicRoot: () => dataPath,
    privateRoot: () => dataPath,
    canonicalRoot: () => { throw new Error('no git'); },
    gitCheckoutRoot: () => { throw new Error('no git'); },
    approvalLockKey: () => dataPath,
    async publishedSnapshot() {
      activeBinding = false;
      return null;
    },
  };
  await assert.rejects(
    createVignetteWriter(fencedRepo, {
      beforePush: async () => {
        fenceCalls++;
        if (!activeBinding) throw new Error('source binding revoked');
      },
    })(pubProposal),
    /source binding revoked/,
  );
  assert.equal(fenceCalls, 1);
  assert.equal(existsSync(join(dataPath, `docs/taste/vignettes/${deriveSlug(pubProposal)}.md`)), false);
  assert.equal(existsSync(join(dataPath, 'docs/taste/index.md')), false);

  // 2. Sensitive sibling path also runs final write fence before file write
  let sensitiveFenceCalls = 0;
  const prvProposal = { ...pubProposal, id: 'taste-fence-prv001', privacy: 'sensitive' as const };
  await assert.rejects(
    createVignetteWriter(fencedRepo, {
      beforePush: async () => {
        sensitiveFenceCalls++;
        throw new Error('sensitive fence denied');
      },
    })(prvProposal),
    /sensitive fence denied/,
  );
  assert.equal(sensitiveFenceCalls, 1);
  assert.equal(existsSync(join(dataPath, `private/taste/${deriveSlug(prvProposal)}.md`)), false);

  // 3. Full taste.proposal.decide: revoked origin leaves zero file, zero index, zero checkpoint
  const legacyEvidence = join(root, 'missing-evidence.sqlite');
  const threadId = 'thread-fence-e2e';
  const sourceMessageId = 'msg-fence-origin';
  const cardMessageId = 'msg-fence-card';
  const messages = new Map([
    [
      sourceMessageId,
      {
        id: sourceMessageId,
        threadId,
        userId: owner,
        catId: null,
        content: 'Original message to revoke.',
        mentions: [],
        timestamp: 1796993000000,
        sourceRevision: 'rev-fence',
        from: { kind: 'user' as const, userId: owner },
      },
    ],
  ]);
  const e2eDataPath = join(root, 'e2e-fence-data');
  const base = host(fakeKv().port, legacyEvidence, root) as ReturnType<typeof host> &
    Pick<MemoryHostPorts, 'memorySource'>;
  let invocationCurrent = true;
  const ports = {
    ...base,
    dataPath: e2eDataPath,
    memoryDatabase: { canonicalPath: legacyEvidence, storageFormat: 1 as const, installPrivateSqlite: true as const },
    memoryData: { dataDir: root, eventDbPath: ':memory:', tasteOwnerUserId: owner },
    memorySource: {
      ...base.memorySource,
      async caller() {
        return { userId: owner, viewer: { type: 'user' as const }, threadId, invocationId: 'inv-fence', privateOwnerAccess: true };
      },
      async assertCurrent() {
        if (!invocationCurrent) throw new Error('invocation revoked');
      },
    },
    threads: {
      ...base.threads,
      async get(id: string) {
        return id === threadId
          ? { id, createdBy: owner, deepLinkUrl: `/thread/${id}`, title: 'Fence Thread', preferredCats: [], featureRefs: [], createdAt: 1, lastActiveAt: 2 }
          : null;
      },
      async list() { return []; },
      async readMessages() { return []; },
      async invocationBinding() { return { kind: 'unverified' as const }; },
    },
    messaging: {
      ...base.messaging,
      async get(id: string) { return messages.get(id) ?? null; },
      async findSent() { return null; },
      async send() {
        messages.set(cardMessageId, {
          id: cardMessageId, threadId, userId: owner, catId: null, content: 'card',
          mentions: [], timestamp: 2, sourceRevision: 'rev-c', from: { kind: 'user' as const, userId: owner },
        });
        return { messageId: cardMessageId, threadId };
      },
      async subscribe() {},
      async unsubscribe() {},
    },
  };
  const active = await createMemoryPluginModule().create(manifest).start(ports);
  try {
    const dispatch = active.actions['memory.dispatch']!;
    const proposed = await dispatch(
      {
        operation: 'taste.propose',
        input: {
          scene: 'Revoked before write.',
          quote: 'Original message to revoke.',
          tags: ['fence'],
          dimension: 'cognitive-honesty',
          privacy: 'public',
          clientRequestId: 'fence-e2e-proposal-001',
        },
      },
      { userId: owner, threadId, invocationId: 'inv-fence', catId: 'neo', originTriggerMessageId: sourceMessageId, async assertCurrent() {} },
    ) as { proposalId: string };
    const preview = await dispatch(
      { operation: 'taste.proposal.preview', input: { proposalId: proposed.proposalId } },
      confirmedBrowserActor(),
    ) as { digest: string };

    // Revoke origin message before decide -> refused with zero file/index/checkpoint
    messages.delete(sourceMessageId);
    const denied = await dispatch(
      {
        operation: 'taste.proposal.decide',
        input: { proposalId: proposed.proposalId, action: 'approve', decidedAt: 1796993010000, decisionDigest: preview.digest },
      },
      confirmedBrowserActor(),
    ) as { status: number; code?: string };
    assert.equal(denied.status, 409);
    assert.equal(denied.code, 'origin_not_eligible');
    assert.equal(existsSync(join(e2eDataPath, 'docs/taste/vignettes')), false);
    assert.equal(existsSync(join(e2eDataPath, 'docs/taste/index.md')), false);
    const state = await dispatch(
      { operation: 'taste.proposal.get', input: { proposalId: proposed.proposalId } },
      confirmedBrowserActor(),
    ) as { status: string };
    assert.equal(state.status, 'pending');

    // Now restore origin and revoke caller mid-write via browser actor assertCurrent -> rolls back with zero file/index/checkpoint
    messages.set(sourceMessageId, {
      id: sourceMessageId,
      threadId,
      userId: owner,
      catId: null,
      content: 'Original message to revoke.',
      mentions: [],
      timestamp: 1796993000000,
      sourceRevision: 'rev-fence',
      from: { kind: 'user' as const, userId: owner },
    });
    let assertCount = 0;
    const revokingActor = {
      ...confirmedBrowserActor(),
      async assertCurrent() {
        assertCount++;
        // Allow initial pre-claim/claim checks, then revoke on the final write fence inside writeLocalPublicVignette
        if (assertCount >= 4) throw new Error('in-flight approval revoked');
      },
    };
    const midRevoked = await dispatch(
      {
        operation: 'taste.proposal.decide',
        input: { proposalId: proposed.proposalId, action: 'approve', decidedAt: 1796993020000, decisionDigest: preview.digest },
      },
      revokingActor,
    ) as { status: number; detail?: string };
    assert.equal(midRevoked.status, 500);
    assert.match(midRevoked.detail ?? '', /in-flight approval revoked/);
    assert.equal(existsSync(join(e2eDataPath, 'docs/taste/vignettes')), false);
    assert.equal(existsSync(join(e2eDataPath, 'docs/taste/index.md')), false);
    const afterMidRevoke = await dispatch(
      { operation: 'taste.proposal.get', input: { proposalId: proposed.proposalId } },
      confirmedBrowserActor(),
    ) as { status: string };
    assert.equal(afterMidRevoke.status, 'pending');
  } finally {
    await active.stop?.({ reason: 'test-end' });
  }
});

test('symlinked parent dirs, leaf files, sensitive dirs, and tombstone dirs fail closed without touching outside files', { skip: process.platform === 'win32' }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'taste-local-symlink-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const outside = join(root, 'outside');
  await mkdir(outside, { recursive: true });
  const victimFile = join(outside, 'victim.md');
  await writeFile(victimFile, 'DO NOT MODIFY\n');

  const sample = (id: string, privacy: 'public' | 'sensitive' = 'public') => ({
    id,
    catId: 'neo',
    privacy,
    dimension: 'authentic-expression' as const,
    createdAt: 1796993100000,
    quote: 'Boundary check.',
    scene: 'Prevent symlink writes outside dataPath.',
    tags: ['security'],
    decisionDigest: 'c'.repeat(64),
  });
  const makeRepo = (data: string, snapshotContent?: string, snapshotPath?: string) => ({
    localPublicRoot: () => data,
    privateRoot: () => data,
    canonicalRoot: () => { throw new Error('no git'); },
    gitCheckoutRoot: () => { throw new Error('no git'); },
    approvalLockKey: () => data,
    async publishedSnapshot() {
      if (!snapshotContent || !snapshotPath) return null;
      return {
        async list() { return [snapshotPath]; },
        async read(path: string) { return path === snapshotPath ? snapshotContent : null; },
      };
    },
  });

  // 1. Parent symlink on docs/taste/vignettes
  const parentData = join(root, 'parent-link-data');
  await mkdir(join(parentData, 'docs/taste'), { recursive: true });
  await symlink(outside, join(parentData, 'docs/taste/vignettes'));
  const p1 = sample('taste-sym-000001');
  await assert.rejects(createVignetteWriter(makeRepo(parentData))(p1), /not a real directory/);
  assert.equal(existsSync(join(outside, `${deriveSlug(p1)}.md`)), false);

  // 2. Leaf symlink on docs/taste/index.md and vignette target
  const leafData = join(root, 'leaf-link-data');
  await mkdir(join(leafData, 'docs/taste/vignettes'), { recursive: true });
  await symlink(victimFile, join(leafData, 'docs/taste/index.md'));
  await assert.rejects(createVignetteWriter(makeRepo(leafData))(sample('taste-sym-000002')), /not a regular file/);
  assert.equal(await readFile(victimFile, 'utf8'), 'DO NOT MODIFY\n');

  // 3. Sensitive sibling parent symlink (private/taste -> outside)
  const privData = join(root, 'priv-link-data');
  await mkdir(join(privData, 'private'), { recursive: true });
  await symlink(outside, join(privData, 'private/taste'));
  const p3 = sample('taste-sym-000003', 'sensitive');
  await assert.rejects(createVignetteWriter(makeRepo(privData))(p3), /not a real directory/);
  assert.equal(existsSync(join(outside, `${deriveSlug(p3)}.md`)), false);

  // 4. COW / tombstone symlink in TasteMemoryProjectionWriter
  const tombData = join(root, 'tomb-link-data');
  await mkdir(join(tombData, 'docs/taste'), { recursive: true });
  await symlink(outside, join(tombData, 'docs/taste/tombstones'));
  const snapPath = 'docs/taste/vignettes/authentic-expression-security-snap01.md';
  const snapBody = formatVignette(sample('taste-sym-snap01'));
  const snapRev = `sha256:${createHash('sha256').update(snapBody).digest('hex')}`;
  const writer = new TasteMemoryProjectionWriter(makeRepo(tombData, snapBody, snapPath));
  await assert.rejects(
    writer.apply({
      ownerUserId: owner,
      sourcePath: snapPath,
      command: {
        action: 'hard_forget',
        requestId: 'req-symlink-tomb-0000000000000001',
        expectedRevision: snapRev,
        confirmed: true,
      },
      recordTargetRevision: async () => {},
    }),
    /source_unavailable/,
  );
  assert.equal(await readFile(victimFile, 'utf8'), 'DO NOT MODIFY\n');
});

test('partial vignette/index write recovers on identical retry, rejects mismatched content/tombstone/revoked retry', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'taste-local-partial-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataPath = join(root, 'partial-data');
  await mkdir(dataPath, { recursive: true });

  const proposal = {
    id: 'taste-partial-rec001',
    catId: 'neo',
    privacy: 'public' as const,
    dimension: 'creative-craft' as const,
    createdAt: 1796993200000,
    quote: 'Keep partial writes recoverable.',
    scene: 'Simulating failure between vignette write and index update.',
    tags: ['recovery'],
    decisionDigest: 'd'.repeat(64),
  };

  let injectFault = true;
  const repo = {
    localPublicRoot: () => dataPath,
    privateRoot: () => dataPath,
    canonicalRoot: () => { throw new Error('no git'); },
    gitCheckoutRoot: () => { throw new Error('no git'); },
    approvalLockKey: () => dataPath,
    async publishedSnapshot() {
      if (injectFault) {
        injectFault = false;
        await mkdir(join(dataPath, 'docs/taste/index.md'), { recursive: true });
      }
      return null;
    },
  };

  // First attempt writes vignette then fails on index.md directory fault
  await assert.rejects(createVignetteWriter(repo)(proposal));
  const vignetteRelPath = `docs/taste/vignettes/${deriveSlug(proposal)}.md`;
  assert.equal(existsSync(join(dataPath, vignetteRelPath)), true);

  // Clear directory fault
  await rm(join(dataPath, 'docs/taste/index.md'), { recursive: true, force: true });
  assert.equal(existsSync(join(dataPath, 'docs/taste/index.md')), false);

  // Mismatched content against partial vignette must still be rejected
  await assert.rejects(
    createVignetteWriter(repo)({ ...proposal, quote: 'Tampered content on retry.' }),
    /publication conflict/,
  );
  assert.equal(existsSync(join(dataPath, 'docs/taste/index.md')), false);

  // Revoked fence during partial retry must still refuse to write index
  await assert.rejects(
    createVignetteWriter(repo, {
      beforePush: async () => { throw new Error('retry authority revoked'); },
    })(proposal),
    /retry authority revoked/,
  );
  assert.equal(existsSync(join(dataPath, 'docs/taste/index.md')), false);

  // Identical authorized retry reconciles missing index cleanly
  const recovered = await createVignetteWriter(repo)(proposal);
  assert.equal(recovered.path, vignetteRelPath);
  assert.equal(existsSync(join(dataPath, 'docs/taste/index.md')), true);
  assert.match(await readFile(join(dataPath, 'docs/taste/index.md'), 'utf8'), new RegExp(deriveSlug(proposal)));

  // Subsequent reader sees the persisted vignette cleanly
  const reader = new TasteMemoryReader(repo, owner);
  const readBack = await reader.read({ ownerUserId: owner, sourcePath: vignetteRelPath });
  assert.equal(readBack?.payload.quotes[0], proposal.quote);
});

test('legacy Git-only FileTasteRepository with origin/main retains canonical main/private/taste in Cue resolution', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'taste-legacy-private-cue-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const gitRoot = join(root, 'repo');
  await mkdir(join(gitRoot, 'docs/taste/vignettes'), { recursive: true });
  await mkdir(join(gitRoot, 'private/taste'), { recursive: true });
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: gitRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', 'Legacy Cue Test');
  git('config', 'user.email', 'legacy-cue@example.invalid');
  git('config', 'commit.gpgsign', 'false');

  await writeFile(
    join(gitRoot, 'docs/taste/vignettes/public.md'),
    sampleVignette({
      quote: 'Published public preference.',
      scene: 'Legacy Git main.',
      tags: ['public'],
      dimension: 'authentic-expression',
      privacy: 'public',
      proposalId: 'legacy-pub-1',
    }),
  );
  await writeFile(
    join(gitRoot, 'private/taste/private.md'),
    sampleVignette({
      quote: 'Legacy private preference in main worktree.',
      scene: 'Legacy private folder.',
      tags: ['private'],
      dimension: 'cognitive-honesty',
      privacy: 'sensitive',
      proposalId: 'legacy-prv-1',
    }),
  );
  git('add', 'docs');
  git('commit', '-m', 'Seed legacy public taste');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');

  const legacyRepo = new FileTasteRepository(gitRoot);
  const cueSource = new CanonicalTasteMemoryCueSource(legacyRepo, owner);
  const resolved = await cueSource.resolve({
    ownerUserId: owner,
    stage: 'review',
    selectedSkill: 'co-creation-docs',
    featureId: 'F2411',
  });
  assert.ok(resolved);
  assert.deepEqual(resolved.dimensions, ['authentic-expression', 'cognitive-honesty']);
  assert.equal(resolved.visibility, 'owner_private');
});
