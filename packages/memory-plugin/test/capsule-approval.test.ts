import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir, mkdtemp, readFile, readdir, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {createMemoryPluginModule} from '../dist/plugin-entrypoint.js';
import {fakeKv, host, manifest, seedEvidenceDatabase} from './host-fixture.js';

for (const existingName of ['capsule.md', 'operator-capsule.md']) {
test(`approved Capsules retain ${existingName} and its source across writes and retries`, async () => {
  const root = await mkdtemp(join(tmpdir(), 'approved-capsule-'));
  const db = join(root, 'evidence.sqlite');
  seedEvidenceDatabase(db);
  const profile = join(root, 'profiles', 'fixture-owner');
  await mkdir(profile, {recursive: true});
  const beforeContent = existingName === 'operator-capsule.md' ? 'older capsule' : '';
  if (beforeContent) await writeFile(join(profile, existingName), beforeContent);
  const active = await createMemoryPluginModule().create(manifest).start(host(fakeKv().port, db, root));
  const actions = active.actions as Record<string, (request: unknown) => Promise<unknown>>;
  const dispatch = (step: string, changes = {}) => actions['memory.dispatch']!({
    operation: 'profile.approveCapsule', input: {
      step, proposalId: 'proposal-qa', sourceCatId: 'kit', sourceThreadId: 'thread-1', rationale: 'reviewed',
      signalProvenance: {kind: 'cat-declared', sourceThreadId: 'thread-1', sourceMessageId: 'message-1'},
      expectedRevision: 'sha256:' + createHash('sha256').update(beforeContent).digest('hex'),
      beforeContent, afterContent: 'approved capsule', recovering: false, ...changes,
    },
  });
  try {
    const descriptor = await actions['memory.describe']!({}) as {operations:string[]};
    assert.ok(descriptor.operations.includes('profile.approveCapsule'));
    assert.deepEqual(await dispatch('content'), {outcome:'written'});
    assert.equal(await readFile(join(profile,existingName),'utf8'),'approved capsule');
    assert.deepEqual((await readdir(profile)).filter(name => name.endsWith('.md')), [existingName]);
    assert.deepEqual(await dispatch('content'), {outcome:'stale_revision'});
    assert.deepEqual(await dispatch('content',{recovering:true}), {outcome:'written'});
    assert.deepEqual(await dispatch('provenance'), {outcome:'written'});
    assert.deepEqual(await dispatch('provenance'), {outcome:'written'});
    const sourcePath = join(profile,'provenance','proposal-qa-kit-capsule.md');
    const provenance = await readFile(sourcePath,'utf8');
    assert.match(provenance, /- signalSourceMessage: message-1/);
    assert.ok(provenance.endsWith(`## Before (pinned at propose)\n\n${beforeContent}\n\n## After\n\napproved capsule\n`));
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
}

for (const [layer, operation, relativePath, scopedInput] of [
  ['corpus', 'profile.approveCorpus', 'corpus/shared-facts.md', {}],
  ['primer', 'profile.approvePrimer', 'relationship/fixture-persona-primer.md', { relationshipKey: 'fixture-persona' }],
] as const) {
  test(`approved ${layer} shares the canonical file and serializes competing revisions`, async () => {
    const root = await mkdtemp(join(tmpdir(), `approved-${layer}-`));
    const db = join(root, 'evidence.sqlite');
    seedEvidenceDatabase(db);
    const profile = join(root, 'profiles', 'fixture-owner');
    const target = join(profile, relativePath);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, 'historical owner data');
    const active = await createMemoryPluginModule().create(manifest).start(host(fakeKv().port, db, root));
    const actions = active.actions as Record<string, (request: unknown) => Promise<unknown>>;
    const dispatch = (step: string, proposalId: string, afterContent: string, recovering = false) =>
      actions['memory.dispatch']!({
        operation,
        input: {
          ...scopedInput, step, proposalId, afterContent, recovering, sourceCatId: 'kit', sourceThreadId: 'thread-1',
          rationale: 'reviewed',
          signalProvenance: { kind: 'cat-declared', sourceThreadId: 'thread-1', sourceMessageId: 'message-1' },
          beforeContent: 'historical owner data',
          expectedRevision: 'sha256:' + createHash('sha256').update('historical owner data').digest('hex'),
        },
      });
    try {
      const descriptor = await actions['memory.describe']!({}) as { operations: string[] };
      assert.ok(descriptor.operations.includes(operation));
      assert.deepEqual(await Promise.all([dispatch('content', 'proposal-1', 'first'), dispatch('content', 'proposal-2', 'second')]),
        [{ outcome: 'written' }, { outcome: 'stale_revision' }]);
      assert.equal(await readFile(target, 'utf8'), 'first');
      assert.deepEqual(await dispatch('content', 'proposal-1', 'first', true), { outcome: 'written' });
      assert.deepEqual(await dispatch('provenance', 'proposal-1', 'first'), { outcome: 'written' });
      const path = join(profile, 'provenance', `proposal-1-kit-${layer}.md`);
      const provenance = await readFile(path, 'utf8');
      assert.ok(provenance.includes(`- target: ${relativePath}\n`));
      assert.match(provenance, /- signalSourceMessage: message-1/);
      assert.match(provenance, /## Before \(pinned at propose\)\n\nhistorical owner data\n\n## After\n\nfirst\n$/);
      assert.deepEqual(await dispatch('provenance', 'proposal-1', 'other', true), { outcome: 'source_conflict' });
      assert.equal(await readFile(path, 'utf8'), provenance);
    } finally {
      await active.stop?.({ reason: 'test' });
    }
  });
}
