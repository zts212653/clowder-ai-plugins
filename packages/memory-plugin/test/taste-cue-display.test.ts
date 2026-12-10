import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { tasteCueDisplayResultSchema } from '@clowder-ai/plugin-memory-contract/taste';
import Database from 'better-sqlite3';
import { EXPLICIT_APPROVED_TASTE_TRIGGERS } from '../src/cue/ExplicitApprovedTasteTriggerCatalog.js';
import { CanonicalTasteMemoryCueSource } from '../src/cue/sources/TasteMemoryCueSource.js';
import {
  F315_WORKSPACE_READABILITY_TASTE_BUNDLE_V1,
  tasteTaskBundleAnchor,
} from '../src/cue/TasteTaskBundleCatalog.js';
import { createTasteCueDisplayDispatch } from '../src/operations/taste-cue-display.js';
import { tasteMemoryId, tasteSourceAnchor } from '../src/taste/taste-memory-identity.js';
import { TasteMemoryLifecycleStore } from '../src/taste/TasteMemoryLifecycleStore.js';
import { FileTasteRepository } from '../src/taste/TasteRepository.js';
import { TasteMemoryReader } from '../src/taste/TasteMemoryReader.js';

test('Taste cue availability and metadata preserve canonical revision, history and shared navigation', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'taste-cue-display-'));
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  const owner = 'owner',
    threadId = 'default',
    invocationId = 'historical-turn';
  const explicit = EXPLICIT_APPROVED_TASTE_TRIGGERS[0];
  const bundle = F315_WORKSPACE_READABILITY_TASTE_BUNDLE_V1;
  const bundledPath = bundle.sourcePaths[0]!;
  const write = (path: string, tags: readonly string[]) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      file,
      [
        '---',
        'when: "2026-12-09"',
        'quotes: ["Canonical Taste"]',
        'scene: "private details"',
        'tags: ' + JSON.stringify(tags),
        'dimension: cognitive-honesty',
        'catId: codex',
        'proposalId: proposal',
        '---',
      ].join('\n'),
    );
  };
  write(explicit.sourcePath, explicit.requiredTags);
  write(bundledPath, ['historical']);
  const repository = { canonicalRoot: () => root, approvalLockKey: () => root };
  const lifecycle = new TasteMemoryLifecycleStore(db);
  const canon = new CanonicalTasteMemoryCueSource(repository, owner, lifecycle);
  const reader = new TasteMemoryReader(repository, owner, { lifecycle });
  const explicitRead = await reader.read({
    ownerUserId: owner,
    sourcePath: explicit.sourcePath,
  });
  const bundleRead = await reader.read({
    ownerUserId: owner,
    sourcePath: bundledPath,
  });
  const dimensions = await canon.resolve({
    ownerUserId: owner,
    featureId: 'F315',
    selectedSkill: 'writing-plans',
    stage: 'review',
  });
  assert.ok(explicitRead && bundleRead && dimensions);
  const anchor = tasteSourceAnchor(explicit.sourcePath);
  const bundleAnchor = tasteTaskBundleAnchor(bundle.bundleId, bundledPath);
  let originThreadReadable = true;
  const source = {
    async caller() {
      return {
        userId: owner,
        viewer: { type: 'user' as const },
        threadId,
        invocationId,
        privateOwnerAccess: true,
      };
    },
    async canReadThread(id: string) {
      return id === threadId || (id === 'original' && originThreadReadable);
    },
    async assertCurrent() {},
  };
  const actor = {
    userId: owner,
    catId: 'user',
    threadId,
    invocationId,
    browserAuthority: 'session' as const,
    assertCurrent: source.assertCurrent,
  };
  const dispatch = createTasteCueDisplayDispatch({
    taste: { owner, repository, lifecycle },
    source,
    approved: (_owner, coordinate) =>
      coordinate.proposalId === 'proposal' && coordinate.sourcePath === explicit.sourcePath
        ? { threadId: 'original', sourceMessageId: 'original-message' }
        : null,
    messaging: {
      async get(id) {
        return id === 'original-message'
          ? {
              id,
              threadId: 'original',
              userId: owner,
              catId: null,
              content: 'private details',
              from: { kind: 'user', userId: owner },
              deliveryStatus: 'queued',
              timestamp: 1,
              mentions: [],
              sourceRevision: 'fixture',
            }
          : null;
      },
    },
  });
  const read = (
    kind: 'availability' | 'metadata',
    selected = anchor,
    revision = explicitRead.revision,
    caller = actor,
  ) =>
    dispatch(
      {
        operation: 'taste.cue_display',
        input: { anchor: selected, revision, kind },
      },
      caller,
    ).then(tasteCueDisplayResultSchema.parse);
  assert.deepEqual(await read('availability'), { status: 'available' });
  assert.deepEqual(await read('availability', bundleAnchor, bundleRead.revision), { status: 'available' });
  const dimensionAnchor = 'taste-dimensions:' + dimensions.dimensions.join(',');
  assert.deepEqual(await read('availability', dimensionAnchor, dimensions.revision), { status: 'available' });
  assert.deepEqual(await read('metadata', dimensionAnchor, dimensions.revision), {
    status: 'ready',
    title: 'Canonical Taste；Canonical Taste',
    message: null,
  });
  const metadata = {
    status: 'ready',
    title: 'Canonical Taste',
    memoryId: tasteMemoryId(explicit.sourcePath),
    message: { threadId: 'original', messageId: 'original-message' },
  };
  assert.deepEqual(await read('metadata'), metadata);
  originThreadReadable = false;
  assert.deepEqual(await read('metadata'), { ...metadata, message: null });
  assert.deepEqual(await read('metadata', anchor, 'previous'), {
    status: 'not_available',
    invalidationReason: 'source_corrected',
  });
  assert.deepEqual(await read('availability', anchor, 'previous'), {
    status: 'not_available',
    invalidationReason: 'source_corrected',
  });
  assert.deepEqual(
    await read('metadata', anchor, explicitRead.revision, {
      ...actor,
      userId: 'foreign',
    }),
    { status: 'not_available', invalidationReason: 'scope_revoked' },
  );
  assert.deepEqual(await read('metadata', 'taste-vignette:private/taste/not-recorded.md'), { status: 'not_available' });
  assert.deepEqual(await read('availability', 'taste-vignette:private/taste/not-recorded.md'), {
    status: 'not_available',
    invalidationReason: 'source_forgotten',
  });

  const setLifecycle = db.prepare(`
    INSERT OR REPLACE INTO taste_memory_lifecycle(owner_user_id,source_path,memory_id,status,updated_at)
    VALUES (?, ?, ?, ?, '2026-12-09')
  `);
  setLifecycle.run(owner, explicit.sourcePath, tasteMemoryId(explicit.sourcePath), 'retired');
  assert.deepEqual(await read('metadata'), {
    status: 'not_available',
    invalidationReason: 'source_corrected',
  });
  setLifecycle.run(owner, explicit.sourcePath, tasteMemoryId(explicit.sourcePath), 'forgotten');
  assert.deepEqual(await read('metadata'), {
    status: 'not_available',
    invalidationReason: 'source_forgotten',
  });
  assert.deepEqual(await read('availability'), {
    status: 'not_available',
    invalidationReason: 'source_forgotten',
  });
});

test(
  'Taste snapshot resolves one root without synchronously probing Git',
  { skip: process.platform === 'win32' },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'memory-taste-io-'));
    const previousPath = process.env.PATH;
    const synchronous = t.mock.method(childProcess, 'execFileSync', () =>
      assert.fail('Taste read ran synchronous Git'),
    );
    syncBuiltinESMExports();
    t.after(async () => {
      synchronous.mock.restore();
      syncBuiltinESMExports();
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      await rm(root, { recursive: true, force: true });
    });
    const bin = join(root, 'bin');
    const vignettes = join(root, 'docs', 'taste', 'vignettes');
    const log = join(root, 'calls');
    const git = join(bin, 'git');
    await mkdir(bin);
    await mkdir(vignettes, { recursive: true });
    await writeFile(
      git,
      `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\n/bin/sleep 0.04\ncase "$1" in\nrev-parse) printf '%s\\n' '${root}' ;;\nworktree) printf 'worktree ${root}\\000branch refs/heads/main\\000' ;;\nesac\n`,
    );
    await chmod(git, 0o755);
    process.env.PATH = bin + ':' + previousPath;
    await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        writeFile(
          join(vignettes, index + '.md'),
          '---\nwhen: today\nquotes: []\nscene: exact source ' +
            index +
            '\ntags: [design]\ndimension: cognitive-honesty\n---\n',
        ),
      ),
    );
    await symlink(join(vignettes, '0.md'), join(vignettes, 'link.md'));
    const source = new CanonicalTasteMemoryCueSource(new FileTasteRepository(root), 'owner');
    let ticks = 0;
    const timer = setInterval(() => {
      ticks++;
    }, 5);
    const result = await source
      .resolve({
        ownerUserId: 'owner',
        stage: 'review',
        selectedSkill: 'request-review',
        featureId: 'F1',
      })
      .finally(() => clearInterval(timer));
    assert.ok(result);
    assert.ok(ticks >= 3);
    const calls = (await readFile(log, 'utf8')).trim().split('\n');
    assert.deepEqual(
      calls.filter((call) => /^(rev-parse|worktree) /.test(call)),
      ['rev-parse --show-toplevel', 'worktree list --porcelain -z'],
    );
    for (const ref of ['refs/remotes/origin/main', 'refs/cat-cafe/taste/published'])
      assert.ok(calls.some((call) => call.startsWith('for-each-ref ') && call.split(' ').includes(ref)));
    const payload = await source.read({
      ownerUserId: 'owner',
      anchor: 'taste-dimensions:cognitive-honesty',
      expectedRevision: result.revision,
    });
    assert.equal(payload.status, 'ok');
    assert.ok(payload.status === 'ok' && typeof payload.payload === 'object' && payload.payload !== null);
    assert.ok('totalCount' in payload.payload);
    assert.equal(payload.payload.totalCount, 12);
  },
);
