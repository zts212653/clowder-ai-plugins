import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir, mkdtemp, readFile, readdir, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createMemoryPluginModule} from '../dist/plugin-entrypoint.js';
import {fakeKv, host, manifest, seedEvidenceDatabase} from './host-fixture.js';

test('approved Capsules retain the exact target and source across first writes and retries', async () => {
  const root = await mkdtemp(join(tmpdir(), 'approved-capsule-'));
  const db = join(root, 'evidence.sqlite');
  seedEvidenceDatabase(db);
  const profile = join(root, 'profiles', 'fixture-owner');
  await mkdir(profile, {recursive: true});
  const active = await createMemoryPluginModule().create(manifest).start(host(fakeKv().port, db, root));
  const actions = active.actions as Record<string, (request: unknown) => Promise<unknown>>;
  const dispatch = (step: string, changes = {}) => actions['memory.dispatch']!({
    operation: 'profile.approveCapsule', input: {
      step, proposalId: 'proposal-qa', sourceCatId: 'kit', sourceThreadId: 'thread-1', rationale: 'reviewed',
      signalProvenance: {kind: 'cat-declared', sourceThreadId: 'thread-1', sourceMessageId: 'message-1'},
      expectedRevision: 'sha256:' + createHash('sha256').update('').digest('hex'),
      beforeContent: '', afterContent: 'approved capsule', recovering: false, ...changes,
    },
  });
  try {
    const descriptor = await actions['memory.describe']!({}) as {operations:string[]};
    assert.ok(descriptor.operations.includes('profile.approveCapsule'));
    assert.deepEqual(await dispatch('content'), {outcome:'written'});
    assert.equal(await readFile(join(profile,'capsule.md'),'utf8'),'approved capsule');
    assert.deepEqual(await dispatch('content'), {outcome:'stale_revision'});
    assert.deepEqual(await dispatch('content',{recovering:true}), {outcome:'written'});
    assert.deepEqual(await dispatch('provenance'), {outcome:'written'});
    assert.deepEqual(await dispatch('provenance'), {outcome:'written'});
    const sourcePath = join(profile,'provenance','proposal-qa-kit-capsule.md');
    const provenance = await readFile(sourcePath,'utf8');
    assert.match(provenance, /- signalSourceMessage: message-1/);
    assert.match(provenance, /## Before \(pinned at propose\)\n\n\n\n## After\n\napproved capsule\n$/);
    assert.deepEqual(await readdir(join(profile,'provenance')), ['proposal-qa-kit-capsule.md']);
    await writeFile(sourcePath, provenance.slice(0, 23));
    assert.deepEqual(await dispatch('provenance'), {outcome:'source_conflict'});
    assert.deepEqual(await dispatch('provenance',{recovering:true}), {outcome:'written'});
    assert.equal(await readFile(sourcePath,'utf8'), provenance);
    await writeFile(sourcePath, 'a different saved source');
    assert.deepEqual(await dispatch('provenance',{recovering:true}), {outcome:'source_conflict'});
    assert.equal(await readFile(sourcePath,'utf8'), 'a different saved source');
  } finally {
    await active.stop?.({reason:'test'});
  }
});
