import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { readIndexedProjectCue } from '../src/cue/sources/canonical-project-document.js';
import {
  createEvidenceCueAvailability,
  readProfileCueAvailability,
} from '../src/operations/cue-evidence-profile-availability.js';
import { FileProfileRepository } from '../src/profile/FileProfileRepository.js';
import { CURRENT_CORPUS_PROFILE_URI, CURRENT_RELATIONSHIP_PROFILE_URI } from '../src/profile/profile-contract.js';
import { profileRevisionOf } from '../src/profile/profile-revision.js';

test('private Profile Cue checks the exact historical capsule and corpus revisions without projecting content', () => {
  const home = mkdtempSync(join(tmpdir(), 'profile-cue-availability-'));
  const repository = new FileProfileRepository({ dataDir: home });
  const owner = 'fixture-profile';
  const capsuleAnchor = 'profile:opening-capsule';
  const legacyCapsule = repository.legacyCapsulePath(owner);
  const privateCapsule = '# About you\nProfile body remains private.';
  const corpusAnchor = 'profile:' + CURRENT_CORPUS_PROFILE_URI;
  const corpusContent = '# Shared corpus\nThe exact scoped corpus.';
  const read = (anchor: string, revision: string) =>
    readProfileCueAvailability(repository, owner, { anchor, revision });
  assert.deepEqual(read(capsuleAnchor, profileRevisionOf(privateCapsule)), {
    status: 'not_available',
    invalidationReason: 'source_forgotten',
  });
  mkdirSync(dirname(legacyCapsule), { recursive: true });
  writeFileSync(legacyCapsule, privateCapsule);
  mkdirSync(dirname(repository.corpusPath(owner)), { recursive: true });
  writeFileSync(repository.corpusPath(owner), corpusContent);
  assert.deepEqual(read(capsuleAnchor, profileRevisionOf(privateCapsule)), { status: 'available' });
  assert.deepEqual(read('profile:' + CURRENT_RELATIONSHIP_PROFILE_URI, profileRevisionOf(privateCapsule)), {
    status: 'available',
  });
  assert.deepEqual(read(corpusAnchor, profileRevisionOf(corpusContent)), { status: 'available' });
  assert.deepEqual(read(corpusAnchor, 'stale'), { status: 'not_available', invalidationReason: 'source_corrected' });
  assert.deepEqual(read('profile:opening-primer:project:codex', 'old-grant'), {
    status: 'not_available',
    invalidationReason: 'scope_revoked',
  });
  assert.deepEqual(read('profile:primer:project:codex', 'old-grant'), {
    status: 'not_available',
    invalidationReason: 'scope_revoked',
  });
});

test('private Evidence Cue preserves ADR/feature and LL-098 versions, supersession, and expired collection scope', async (t) => {
  const docs = mkdtempSync(join(tmpdir(), 'evidence-cue-availability-'));
  const db = new Database(':memory:');
  db.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  t.after(() => db.close());
  const date = '2025-12-01';
  const put = db.prepare(
    "INSERT INTO evidence_docs(anchor,kind,status,title,source_path,updated_at) VALUES (?,?,'active',?,?,?)",
  );
  put.run('LL-098', 'lesson', 'Billing infrastructure precedent', null, date);
  put.run('ADR-001', 'decision', 'Accepted architecture', 'decisions/adr.md', date);
  put.run('F312', 'feature', 'Scoped feature', 'features/F312-history.md', date);
  const adr = '---\nstatus: accepted\n---\nThe body is private to the projection.';
  const feature = '# Historical capability';
  const adrPath = 'decisions/adr.md';
  const featurePath = 'features/F312-history.md';
  const paths = [
    [adrPath, adr],
    [featurePath, feature],
  ] as const;
  const digest = (path: string, content: string) =>
    'sha256:' + createHash('sha256').update(path).update('\0').update(content).digest('hex');
  for (const [path, content] of paths) {
    mkdirSync(dirname(join(docs, path)), { recursive: true });
    writeFileSync(join(docs, path), content);
  }
  const read = createEvidenceCueAvailability(db, (input) => readIndexedProjectCue(db, docs, input));
  const billing =
    'sha256:' +
    createHash('sha256')
      .update(
        JSON.stringify({
          anchor: 'LL-098',
          status: 'active',
          title: 'Billing infrastructure precedent',
          updatedAt: date,
        }),
      )
      .digest('hex');
  assert.deepEqual(await read({ anchor: 'LL-098', revision: billing }), { status: 'available' });
  db.prepare("UPDATE evidence_docs SET source_hash='fixture-hash' WHERE anchor='LL-098'").run();
  assert.deepEqual(await read({ anchor: 'LL-098', revision: 'sha256:fixture-hash' }), { status: 'available' });
  assert.deepEqual(await read({ anchor: 'LL-098', revision: billing }), {
    status: 'not_available',
    invalidationReason: 'source_corrected',
  });
  db.prepare("UPDATE evidence_docs SET superseded_by='LL-100' WHERE anchor='LL-098'").run();
  assert.deepEqual(await read({ anchor: 'LL-098', revision: 'sha256:fixture-hash' }), {
    status: 'not_available',
    invalidationReason: 'superseded',
  });
  assert.deepEqual(await read({ anchor: 'ADR-001', revision: digest(adrPath, adr) }), { status: 'available' });
  assert.deepEqual(await read({ anchor: 'F312', revision: digest(featurePath, feature) }), { status: 'available' });
  assert.deepEqual(await read({ anchor: 'F312', revision: 'stale' }), {
    status: 'not_available',
    invalidationReason: 'source_corrected',
  });
  assert.deepEqual(await read({ anchor: 'F313', revision: 'stale' }), {
    status: 'not_available',
    invalidationReason: 'source_forgotten',
  });
  assert.deepEqual(await read({ anchor: 'project-collection:old-source', revision: 'old' }), {
    status: 'not_available',
    invalidationReason: 'scope_revoked',
  });
});
