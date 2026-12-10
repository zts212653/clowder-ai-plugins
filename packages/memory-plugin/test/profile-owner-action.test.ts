import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { profileOwnerActionResultSchema, type ProfileMemoryOwnerAction } from '@clowder-ai/plugin-memory-contract/profile';
import Database from 'better-sqlite3';
import { EVIDENCE_SCHEMA_V84 } from '../src/evidence-schema-v84.js';
import { createProfileOwnerAction, createProfileTargetSerializer } from '../src/operations/profile-owner-action.js';
import { FileProfileRepository } from '../src/profile/FileProfileRepository.js';
import { ProfileMemoryLifecycleStore } from '../src/profile/ProfileMemoryLifecycleStore.js';
import { PROFILE_CORPUS_RELATIVE_PATH } from '../src/profile/profile-contract.js';
import { profileRevisionOf } from '../src/profile/profile-revision.js';

const owner = 'fixture-owner';
const actor = { userId: owner, catId: 'user', browserAuthority: 'confirmed' } as const;
const content = '# Shared facts\n\nOriginal profile fact.\n';
const replace: ProfileMemoryOwnerAction = {
  action: 'replace_content', expectedRevision: profileRevisionOf(content),
  requestId: 'profile-replace-request-12345678901234', content: '# Shared facts\n\nCorrected profile fact.\n',
};

function setup(t: TestContext) {
  const dataDir = mkdtempSync(join(tmpdir(), 'profile-owner-action-'));
  const db = new Database(join(dataDir, 'profile-fixture.sqlite'));
  t.after(() => {
    db.close();
    rmSync(dataDir, { recursive: true });
  });
  db.pragma('foreign_keys = ON');
  db.exec(EVIDENCE_SCHEMA_V84);
  const fileRepository = new FileProfileRepository({ dataDir });
  const corpusPath = fileRepository.corpusPath(owner);
  mkdirSync(dirname(corpusPath), { recursive: true });
  writeFileSync(corpusPath, content);
  const store = new ProfileMemoryLifecycleStore({ db, repository: fileRepository });
  let privateOwnerAccess = true;
  let active = true;
  const source = {
    async caller() { return { userId: owner, viewer: { type: 'user' as const }, privateOwnerAccess, threadId: 'browser', invocationId: 'test' }; },
    async assertCurrent() { if (!active) throw new Error('activation revoked'); },
  };
  let tail = Promise.resolve();
  const storage = {
    db, data: { dataDir, eventDbPath: ':memory:' },
    runWrite<T>(work: () => T | Promise<T>) {
      const next = tail.then(work);
      tail = next.then(() => undefined, () => undefined);
      return next;
    },
  };
  const serializeTarget = createProfileTargetSerializer();
  const operation = (refreshIndex: Parameters<typeof createProfileOwnerAction>[3]['refreshIndex']) =>
    createProfileOwnerAction(store, storage, source, { owner, serializeTarget, refreshIndex });
  const call = (command: ProfileMemoryOwnerAction, memoryId = 'corpus') =>
    ({ operation: 'profile.owner_action', input: { memoryId, command } });
  return {
    db, store, storage, corpusPath, fileRepository, serializeTarget, operation, call,
    revokeOwner: () => { privateOwnerAccess = false; },
    disable: () => { active = false; },
  };
}

test('owner replacement retries index invalidation from durable evidence, then only replays the receipt', async (t) => {
  const f = setup(t);
  let refreshes = 0;
  const fail = f.operation(async () => {
    refreshes += 1;
    return 'error';
  });
  assert.deepEqual(await fail(f.call(replace), actor), { error: 'mutation_unavailable' });
  const revision = profileRevisionOf(replace.content);
  assert.equal(f.store.get(owner, 'corpus')?.revision, revision);
  assert.equal(f.store.getOwnerActionEvidence(owner, 'corpus', replace.requestId)?.applied, true);
  const run = f.operation(async (_owner, assertCurrent) => f.storage.runWrite(async () => {
    await assertCurrent();
    refreshes += 1;
    return 'refreshed' as const;
  }));
  assert.deepEqual(await run(f.call({ ...replace, content: 'Different request body' }), actor), { error: 'idempotency_conflict' });
  const request = f.call(replace);
  const [recovered, duplicate] = await Promise.all([run(request, actor), run(request, actor)]);
  const output = { action: 'replace_content', outcome: 'replayed', memoryId: 'corpus', revision, status: 'active' };
  assert.deepEqual(profileOwnerActionResultSchema.parse(recovered), output);
  assert.deepEqual(duplicate, output);
  assert.equal(refreshes, 2);
  assert.equal(f.db.prepare('SELECT COUNT(*) FROM profile_owner_action_refresh').pluck().get(), 1);
  assert.equal(f.db.prepare('SELECT COUNT(*) FROM profile_memory_owner_action_evidence').pluck().get(), 1);
});

test('hard forget waits for the proposal target lock and finishes only after derived refresh', async (t) => {
  const f = setup(t);
  const provenance = join(f.fileRepository.profileDir(owner), 'provenance', 'proposal-corpus.md');
  const unrelated = join(dirname(provenance), 'unrelated.md');
  mkdirSync(dirname(provenance), { recursive: true });
  writeFileSync(unrelated, '- target: relationship/other-primer.md\n');
  let releaseProposal!: () => void;
  let markProposalStarted!: () => void;
  const proposalRelease = new Promise<void>((resolve) => { releaseProposal = resolve; });
  const proposalStarted = new Promise<void>((resolve) => { markProposalStarted = resolve; });
  const proposal = f.serializeTarget(f.corpusPath, async () => {
    markProposalStarted();
    await proposalRelease;
    writeFileSync(provenance, `- target: ${PROFILE_CORPUS_RELATIVE_PATH}\nPrivate old corpus.\n`);
  });
  await proposalStarted;
  let refreshed = false;
  const command = {
    action: 'hard_forget', expectedRevision: profileRevisionOf(content),
    requestId: 'profile-forget-request-12345678901234', confirmed: true,
  } as const;
  const run = f.operation(async (_owner, assertCurrent) => {
    await assertCurrent();
    assert.equal(existsSync(f.corpusPath), false);
    assert.equal(existsSync(provenance), false);
    assert.equal(existsSync(unrelated), true);
    refreshed = true;
    return 'refreshed';
  });
  const pending = run(f.call(command), actor);
  assert.equal(existsSync(f.corpusPath), true);
  releaseProposal();
  await proposal;
  const result = profileOwnerActionResultSchema.parse(await pending);
  assert.deepEqual(result, {
    action: 'hard_forget', outcome: 'applied', memoryId: 'corpus',
    forgetScope: { canonicalMemory: 'deleted', derivedProjections: 'invalidated', originalSource: 'preserved', immutableAudit: 'retained' },
  });
  assert.equal(refreshed, true);
  assert.deepEqual(await run(f.call(command), actor), { ...result, outcome: 'replayed' });
});

test('profile owner action requires both browser confirmation and a current private owner grant', async (t) => {
  const f = setup(t);
  const run = f.operation(async () => { throw new Error('index must not refresh'); });
  const request = f.call(replace);
  assert.deepEqual(await run(request, { ...actor, browserAuthority: 'session' }), { error: 'not_available' });
  assert.deepEqual(await run(request, { ...actor, userId: 'foreign-user' }), { error: 'not_available' });
  assert.deepEqual(await run(f.call(replace, 'primer:../../outside'), actor), { error: 'not_available' });
  f.disable();
  await assert.rejects(run(request, actor), /activation revoked/);
  f.revokeOwner();
  assert.deepEqual(await run(request, actor), { error: 'not_available' });
  assert.equal(f.store.get(owner, 'corpus')?.content, content);
  assert.equal(f.db.prepare('SELECT COUNT(*) FROM profile_memory_owner_action_evidence').pluck().get(), 0);
  assert.equal(f.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'profile_owner_action_refresh'").get(), undefined);
});
