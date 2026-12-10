import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { type TestContext, test } from 'node:test';
import type { TasteObservatorySnapshot } from '@clowder-ai/plugin-memory-contract/governance';
import {
  tasteViewErrorSchema,
  tasteViewOutputSchemas,
} from '@clowder-ai/plugin-memory-contract/taste';
import { createTasteViewDispatch } from '../src/operations/taste-view.js';
import { tasteMemoryId } from '../src/taste/taste-memory-identity.js';
import { FileTasteRepository } from '../src/taste/TasteRepository.js';

const owner = 'taste-view-owner';
const publicPath = 'docs/taste/vignettes/visual-quality-ELI5-pcpjsd.md';
const privatePath = 'private/taste/legacy-secret.md';
const revision = 'sha256:' + 'a'.repeat(64);
const counts = { presented: 3, drilled: 2, applied: 1, dismissed: 0 };

function fixture(t: TestContext, projectRoot?: string) {
  const root = mkdtempSync(join(tmpdir(), 'taste-owner-view-'));
  const markdown = (visibility: 'public' | 'sensitive') =>
    [
      '---',
      'when: 2026-11-11',
      'quotes: ["Approved sample"]',
      'scene: "Old approved scene"',
      'tags: ["proof"]',
      'dimension: visual-quality',
      'catId: codex',
      'privacy: ' + visibility,
      ...(visibility === 'public' ? ['proposalId: approved-sample'] : ['status: retired']),
      '---',
      '',
    ].join('\n');
  mkdirSync(join(root, 'private/taste'), { recursive: true });
  const privateFile = join(root, privatePath);
  writeFileSync(privateFile, markdown('sensitive'));
  t.after(() => {
    unlinkSync(privateFile);
    rmdirSync(join(root, 'private/taste'));
    rmdirSync(join(root, 'private'));
    rmdirSync(root);
  });

  const facts: TasteObservatorySnapshot = {
    entries: [
      {
        sourcePath: publicPath,
        visibility: 'public',
        dimension: 'visual-quality',
        namedDelivery: {
          trigger: 'eli5',
          counts,
          latest: {
            threadId: 'foreign-thread',
            invocationId: 'private-invocation',
            presentedAt: 25,
            outcome: 'applied',
          },
        },
        search: {
          hits: 2,
          opened: 1,
          unverified: 1,
          latest: { threadId: 'visible-thread', recalledAt: 24, opened: true },
        },
        dimensionHint: null,
      },
    ],
    constellations: [],
    coverage: { scope: 'verified_invocations_and_owner_threads', totalUnverified: 1, sharedUnknownPolicy: 'excluded' },
    dimensionHints: counts,
  };
  const settings = {
    owner,
    privateAccess: true,
    active: true,
    revokeOnSource: false,
    approvalUnavailable: false,
    publicationStatus: 'published' as 'published' | 'not_published' | 'no_git',
    searchUnavailable: false,
    provenance: 'ready' as 'ready' | 'unavailable' | 'not_recorded',
  };
  const calls: string[] = [];
  const proposals = {
    corrections(_owner: string, sourcePath: string) {
      calls.push('corrections:' + sourcePath);
      return sourcePath === publicPath ? [{
        proposalId: 'pending-correction',
        status: 'pending' as const,
        sourceCatId: 'codex',
        sourceThreadId: 'suggestion',
        createdAt: 50,
        expectedRevision: revision,
        reason: 'outdated' as const,
        suggestedPatch: { takeaway: 'Revised hypothesis' },
      }] : [];
    },
    approved(_owner: string, input: { sourcePath: string; proposalId: string }) {
      assert.deepEqual(input, { sourcePath: publicPath, proposalId: 'approved-sample' });
      if (settings.approvalUnavailable) throw new Error('Approval card lookup down');
      return {
        cardMessageId: 'card?message',
        threadId: 'source',
        sourceMessageId: settings.provenance === 'not_recorded' ? undefined : 'original',
        createdAt: 10,
        approvedAt: null,
      };
    },
  };
  const conversation = {
    threads: {
      async get(id: string) {
        return { id, createdBy: id === 'foreign-thread' ? 'foreign-owner' : owner,
          deepLinkUrl: '/thread/' + id, title: id === 'foreign-thread' ? 'Private foreign title' : '',
          preferredCats: [], featureRefs: [], createdAt: 1, lastActiveAt: 2 };
      },
      async list() {
        return [];
      },
    },
    messaging: {
      async get(id: string) {
        if (id === 'original' && settings.revokeOnSource) settings.active = false;
        if (id === 'original' && settings.provenance !== 'ready') return null;
        return { id, threadId: 'source', userId: owner, timestamp: 13, catId: null,
          content: 'Body must not be exposed', mentions: [], sourceRevision: 'revision', from: { kind: 'user' as const, userId: owner } };
      },
    },
  };
  const dispatch = createTasteViewDispatch({
    owner,
    proposals,
    conversation,
    repository: projectRoot !== undefined ? new FileTasteRepository(projectRoot, root) : {
      canonicalRoot: () => root,
      privateRoot: () => root,
      approvalLockKey: () => 'scratch-taste-view',
      async publicationSource() { return settings.publicationStatus; },
      async publishedSnapshot() {
        if (settings.publicationStatus !== 'published') return null;
        return {
          async list() {
            return [publicPath];
          },
          async read(path) {
            return path === publicPath ? markdown('public') : null;
          },
        };
      },
    },
    lifecycle: { isReadable: () => true, candidateFor: () => null },
    source: {
      async caller() {
        return {
          userId: settings.owner,
          viewer: { type: 'user' },
          privateOwnerAccess: settings.privateAccess,
          threadId: 'route',
          invocationId: 'request-id',
        };
      },
      async assertCurrent() {
        if (!settings.active) throw new Error('Taste grant expired');
      },
    },
    async readObservatory(privateAccess) {
      if (!privateAccess || settings.searchUnavailable) return null;
      return facts;
    },
  });
  return { dispatch, settings, calls, markdown };
}

test('Taste list and detail keep old correction, approval and recall fields without unverified coordinates', async (t) => {
  const f = fixture(t);
  const list = tasteViewOutputSchemas['taste.view.list'].parse(
    await f.dispatch({ operation: 'taste.view.list', input: {} }),
  );
  assert.equal(list.readStatus, 'ready');
  assert.deepEqual(list.coverage, { unverified: 1 });
  assert.deepEqual(list.dimensionHints, counts);
  assert.equal(list.entries.length, 2);
  const publicView = list.entries.find((item) => item.visibility === 'public');
  assert.ok(publicView);
  assert.equal(publicView.whenRemembered, '提到 ELI5 时点名递送这条品味');
  assert.equal(publicView.pendingCorrectionCount, 1);
  assert.deepEqual(publicView.approval, {
    status: 'approved',
    proposedAt: 10,
    approvedAt: null,
    href: '/thread/source?message=card%3Fmessage',
  });
  assert.deepEqual(publicView.recall, {
    namedDelivery: { counts, latest: { at: 25, outcome: 'applied', title: null } },
    search: {
      hits: 2,
      opened: 1,
      unverified: 1,
      latest: { at: 24, outcome: 'read', threadId: 'visible-thread', title: '对话 · 标题没有记录下来' },
    },
  });
  assert.doesNotMatch(JSON.stringify(list), /sourcePath|foreign-thread|Private foreign title|private-invocation|correctionProposals/);
  const privateView = list.entries.find((item) => item.visibility === 'private');
  assert.equal(privateView?.status, 'retired');
  assert.deepEqual(privateView?.approval, { status: 'not_recorded' });

  f.settings.approvalUnavailable = true;
  const detail = tasteViewOutputSchemas['taste.view.detail'].parse(
    await f.dispatch({
      operation: 'taste.view.detail',
      input: { memoryId: publicView.id, revision: publicView.revision },
    }),
  );
  assert.deepEqual(detail.approval, { status: 'unavailable' });
  assert.deepEqual(detail.correctionProposals, [
    {
      proposalId: 'pending-correction',
      status: 'pending',
      expectedRevision: revision,
      reason: 'outdated',
      suggestedPatch: { takeaway: 'Revised hypothesis' },
      sourceCatId: 'codex',
      sourceThreadId: 'suggestion',
      createdAt: 50,
    },
  ]);
});

test('Taste bound and provenance reads preserve unavailable, missing source and revision results', async (t) => {
  const f = fixture(t);
  const memoryId = tasteMemoryId(publicPath);
  const detail = tasteViewOutputSchemas['taste.view.detail'].parse(
    await f.dispatch({ operation: 'taste.view.detail', input: { memoryId } }),
  );
  const source = (pin = detail.revision) =>
    f.dispatch({
      operation: 'taste.view.source',
      input: { memoryId, revision: pin },
    });
  assert.deepEqual(tasteViewErrorSchema.parse(await source(revision)), { status: 409, error: 'Revision changed' });
  assert.deepEqual(tasteViewOutputSchemas['taste.view.source'].parse(await source()), {
    status: 'ready',
    title: null,
    canOpen: true,
    threadId: 'source',
    messageId: 'original',
    occurredAt: 13,
    speaker: '你',
  });
  for (const state of ['unavailable', 'not_recorded'] as const) {
    f.settings.provenance = state;
    assert.deepEqual(tasteViewOutputSchemas['taste.view.source'].parse(await source()), {
      status: state,
      title: null,
      canOpen: false,
    });
  }
  f.settings.provenance = 'ready';
  f.settings.revokeOnSource = true;
  await assert.rejects(source(), /Taste grant expired/);
});

test('Taste view uses private files and published Git refs with no checked-out main', async (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'taste-view-detached-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-b', 'next-windows');
  const { dispatch, markdown, settings } = fixture(t, repo);
  const publicFile = join(repo, publicPath);
  mkdirSync(dirname(publicFile), { recursive: true });
  writeFileSync(publicFile, markdown('public'));
  git('add', '--', publicPath);
  git('-c', 'user.name=Taste Test', '-c', 'user.email=taste@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'Fixture');
  git('checkout', '--detach');
  assert.doesNotMatch(git('worktree', 'list', '--porcelain'), /refs\/heads\/main/);
  const list = async () => tasteViewOutputSchemas['taste.view.list'].parse(
    await dispatch({ operation: 'taste.view.list', input: {} }),
  );
  const unpublished = await list();
  assert.equal(unpublished.publicationStatus, 'not_published');
  assert.deepEqual(unpublished.entries.map((item) => item.id), [tasteMemoryId(privatePath)]);
  settings.privateAccess = false;
  assert.deepEqual((await list()).entries, []);

  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  writeFileSync(publicFile, markdown('public').replace('Old approved scene', 'Dirty checkout'));
  const published = await list();
  assert.equal(published.publicationStatus, 'published');
  assert.deepEqual(published.entries.map((item) => item.id), [tasteMemoryId(publicPath)]);
  assert.equal(published.entries[0]?.scene, 'Old approved scene');
});

test('Taste view lists private files when the configured Git directory is absent', async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), 'taste-view-missing-'));
  t.after(() => rmdirSync(scratch));
  const { dispatch } = fixture(t, join(scratch, 'absent'));
  const list = tasteViewOutputSchemas['taste.view.list'].parse(
    await dispatch({ operation: 'taste.view.list', input: {} }),
  );
  assert.equal(list.publicationStatus, 'not_published');
  assert.deepEqual(list.entries.map((item) => item.id), [tasteMemoryId(privatePath)]);
});

test('Taste publication and private authorization preserve reads and partial observatory projections', async (t) => {
  const f = fixture(t);
  const list = (publicationStatus: typeof f.settings.publicationStatus) => {
    f.settings.publicationStatus = publicationStatus;
    return f.dispatch({ operation: 'taste.view.list', input: {} })
      .then(tasteViewOutputSchemas['taste.view.list'].parse);
  };
  assert.deepEqual(
    (await list('not_published')).entries.map((item) => item.id),
    [tasteMemoryId(privatePath)],
  );
  f.settings.privateAccess = false;
  const shared = await list('published');
  assert.equal(shared.readStatus, 'partial');
  assert.equal(shared.coverage, null);
  assert.equal(shared.dimensionHints, null);
  assert.deepEqual(
    shared.entries.map((item) => item.id),
    [tasteMemoryId(publicPath)],
  );
  assert.equal(shared.entries[0]?.recall, null);
  f.settings.publicationStatus = 'not_published';
  const missing = tasteViewErrorSchema.parse(
    await f.dispatch({
      operation: 'taste.view.detail',
      input: { memoryId: tasteMemoryId(publicPath) },
    }),
  );
  assert.deepEqual(missing, { status: 404, error: 'Unavailable' });
  assert.deepEqual(await list('no_git'), {
    readStatus: 'partial', publicationStatus: 'not_published', entries: [], coverage: null, dimensionHints: null,
  });
  f.settings.owner = 'foreign';
  const before = f.calls.length;
  await assert.rejects(list('published'), /taste_view_access_denied/);
  assert.equal(f.calls.length, before);
});
