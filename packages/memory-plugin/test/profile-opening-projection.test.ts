import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FileProfileRepository } from '../src/profile/FileProfileRepository.js';
import { CURRENT_CORPUS_PROFILE_URI, CURRENT_RELATIONSHIP_PROFILE_URI } from '../src/profile/profile-contract.js';
import { createProfileOpeningProjection } from '../src/profile/profile-opening-projection.js';

test('Profile opening uses private cached files, exact member relationships, and refresh after canonical writes', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'profile-opening-projection-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = new FileProfileRepository({ dataDir: root });
  const owner = 'owner';
  const catId = 'member';
  const primer = repo.primerPathForRelationship(owner, 'original-member');
  const corpus = repo.corpusPath(owner);
  const capsule = repo.capsulePath(owner);
  mkdirSync(join(repo.profileDir(owner), 'relationship'), { recursive: true });
  mkdirSync(join(repo.profileDir(owner), 'corpus'), { recursive: true });
  writeFileSync(primer, 'private primer body');
  writeFileSync(corpus, 'private corpus body');
  writeFileSync(capsule, 'private opening capsule');
  let relationshipKey = 'original-member';
  let memberCalls = 0;
  let current = true;
  const member = { catId, displayName: 'Fixture', defaultModel: 'fixture', available: true };
  const project = createProfileOpeningProjection(repo, {
    async list() { return [member]; },
    async get(id) {
      assert.equal(id, catId);
      memberCalls++;
      return { ...member, relationshipKey };
    },
  });
  const assertCurrent = async () => {
    if (!current) throw new Error('opening activation ended');
  };
  project.refresh(owner);
  await project.primeMembers();
  writeFileSync(capsule, 'replacement capsule');
  rmSync(primer);
  rmSync(corpus);
  assert.deepEqual(await project.project('other-owner', catId, assertCurrent), { fragments: [] });
  assert.equal(memberCalls, 1);
  const projected = await project.project(owner, catId, assertCurrent);
  assert.equal(projected.fragments[0]?.text, '## 主人画像\n\nprivate opening capsule');
  const pointers = projected.fragments[1]?.text ?? '';
  assert.ok(pointers.includes(CURRENT_RELATIONSHIP_PROFILE_URI));
  assert.ok(pointers.includes(CURRENT_CORPUS_PROFILE_URI));
  assert.doesNotMatch(pointers, /private primer body|private corpus body/);
  relationshipKey = 'foreign-relationship';
  await project.refreshMember(catId, assertCurrent);
  const changed = (await project.project(owner, catId, assertCurrent)).fragments[1]?.text ?? '';
  assert.ok(changed.includes(CURRENT_CORPUS_PROFILE_URI));
  assert.ok(!changed.includes(CURRENT_RELATIONSHIP_PROFILE_URI));
  current = false;
  await assert.rejects(project.project(owner, catId, assertCurrent), /opening activation ended/);
  current = true;
  project.refresh(owner);
  const refreshed = (await project.project(owner, catId, assertCurrent)).fragments;
  assert.deepEqual(refreshed.map(({ id, text }) => ({ id, text })), [
    { id: 'profile-capsule', text: '## 主人画像\n\nreplacement capsule' },
  ]);
  assert.notEqual(refreshed[0]?.fingerprint, projected.fragments[0]?.fingerprint);
});
