import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import {
  type MemoryProfileProposalPort,
  type ProfileProposalRecord,
  profileProposalDecideResultSchema,
} from '@clowder-ai/plugin-memory-contract/proposals';
import { dispatchProfileApproval } from '../src/operations/profile-approval.js';
import { createProfileProposalDecisionDispatcher } from '../src/operations/profile-proposal-decisions.js';
import { FileProfileRepository } from '../src/profile/FileProfileRepository.js';
import {
  PROFILE_CAPSULE_RELATIVE_PATH,
  PROFILE_CORPUS_RELATIVE_PATH,
  relationshipPrimerRelativePath,
} from '../src/profile/profile-contract.js';
import { profileRevisionOf } from '../src/profile/profile-revision.js';

const owner = 'fixture-owner';
const cat = 'source-cat';
const proposalId = 'proposal-profile-fixture';
const relationshipKey = 'original-relationship';
const initial = 'Previous profile.\n';
const updated = 'Approved profile.\n';

function fixture(targetLayer: ProfileProposalRecord['targetLayer'] = 'primer') {
  const root = mkdtempSync(join(tmpdir(), 'profile-decision-fixture-'));
  const repository = new FileProfileRepository({ dataDir: root });
  const profileDir = repository.profileDir(owner);
  const writtenPath = targetLayer === 'capsule' ? repository.capsuleWritePath(owner)
    : targetLayer === 'corpus' ? repository.corpusPath(owner) : repository.primerPathForRelationship(owner, relationshipKey);
  const provenancePath = join(profileDir, 'provenance', proposalId + '-' + cat + '-' + targetLayer + '.md');
  mkdirSync(dirname(writtenPath), { recursive: true });
  writeFileSync(writtenPath, initial, 'utf8');
  const proposal: ProfileProposalRecord = {
    proposalId, createdBy: owner, sourceCatId: cat, sourceThreadId: 'thread', targetLayer, status: 'pending',
    targetPath: targetLayer === 'capsule' ? PROFILE_CAPSULE_RELATIVE_PATH : targetLayer === 'corpus'
      ? PROFILE_CORPUS_RELATIVE_PATH : relationshipPrimerRelativePath(relationshipKey),
    beforeContent: initial, afterContent: updated,
    baseContentHash: profileRevisionOf(initial).slice('sha256:'.length),
    rationale: 'Fixture signal', signalProvenance: { kind: 'cat-declared', sourceThreadId: 'thread' },
    publicationState: 'anchored',
  };
  let actingOwner = owner;
  let failProvenance = false;
  let failContentCheckpoint = false;
  const calls: string[] = [];
  const decisions: string[] = [];
  const source = {
    async caller() { return { userId: actingOwner, viewer: { type: 'user' as const }, threadId: '', invocationId: 'owner' }; },
    async assertCurrent() {},
  };
  const native: MemoryProfileProposalPort = {
    async readProfileProposal({ proposalId: input }) {
      assert.equal(input, proposalId);
      return actingOwner === owner ? { status: 'owned', proposal: { ...proposal } } : { status: 'foreign' };
    },
    async admitProfileProposalDecision(input) {
      assert.equal(input.proposalId, proposalId);
      decisions.push(input.action);
      return { status: 'ready', writtenPath, provenancePath, ...(targetLayer === 'primer' ? { relationshipKey } : {}) };
    },
    async changeProfileProposal(input) {
      assert.equal(input.proposalId, proposalId);
      switch (input.action) {
        case 'claim':
          calls.push('claim');
          assert.equal(proposal.status, 'pending');
          proposal.status = 'approving';
          break;
        case 'checkpoint':
          calls.push('checkpoint:' + input.step);
          assert.equal(proposal.status, 'approving');
          if (input.step === 'content') {
            if (failContentCheckpoint) throw new Error('content checkpoint unavailable');
            proposal.writtenPath = writtenPath;
          } else proposal.provenancePath = provenancePath;
          break;
        case 'finalize':
          calls.push('finalize');
          assert.equal(proposal.writtenPath, writtenPath);
          assert.equal(proposal.provenancePath, provenancePath);
          proposal.status = 'approved';
          break;
        case 'rollback':
          calls.push('rollback');
          assert.equal(proposal.status, 'approving');
          assert.equal(proposal.writtenPath, undefined);
          proposal.status = 'pending';
          break;
        case 'reject':
          calls.push('reject');
          if (proposal.status !== 'pending') return null;
          proposal.status = 'rejected';
          break;
      }
      return { ...proposal };
    },
  };
  const dispatch = createProfileProposalDecisionDispatcher(source, native, async (request) => {
    const { step, recovering } = request.input;
    calls.push('write:' + step + (recovering ? ':recovery' : ''));
    if (step === 'provenance' && failProvenance) throw new Error('provenance effect unavailable');
    return dispatchProfileApproval(repository, {
      async runWrite<T>(work: () => T | Promise<T>) { return work(); },
    }, source, request);
  });
  return {
    proposal, writtenPath, provenancePath, calls, decisions,
    approve: () => dispatch({ operation: 'profile.proposal.decide', input: { proposalId, action: 'approve' } }).then(
      (value) => profileProposalDecideResultSchema.parse(value)),
    reject: () => dispatch({ operation: 'profile.proposal.decide', input: { proposalId, action: 'reject' } }).then(
      (value) => profileProposalDecideResultSchema.parse(value)),
    get: () => dispatch({ operation: 'profile.proposal.get', input: { proposalId } }),
    asOwner(value: string) { actingOwner = value; },
    failProvenance(value: boolean) { failProvenance = value; },
    failContentCheckpoint(value: boolean) { failContentCheckpoint = value; },
    close() {
      for (const path of [writtenPath, provenancePath]) if (existsSync(path)) rmSync(path);
      for (const directory of [...new Set([dirname(provenancePath), dirname(writtenPath), profileDir, join(root, 'profiles'), root])])
        if (existsSync(directory)) rmdirSync(directory);
    },
  };
}

for (const layer of ['capsule', 'corpus', 'primer'] as const) {
  test('profile approval journals the two exact writes for ' + layer, async (t) => {
    const f = fixture(layer);
    t.after(() => f.close());
    assert.deepEqual(await f.get(), { proposalId, status: 'pending' });
    const effect = await f.approve();
    assert.deepEqual(effect, {
      proposalId, status: 'approved', writtenPath: f.writtenPath, recovered: false,
      revision: profileRevisionOf(updated), targetLayer: layer,
      cacheInvalidation: { ownerUserId: owner, ...(layer === 'primer' ? { sourceCatId: cat } : {}) },
    });
    assert.equal(readFileSync(f.writtenPath, 'utf8'), updated);
    assert.match(readFileSync(f.provenancePath, 'utf8'), /signalKind: cat-declared/);
    assert.deepEqual(f.calls, ['claim', 'write:content', 'checkpoint:content', 'write:provenance', 'checkpoint:provenance', 'finalize']);
    assert.deepEqual(await f.approve(), effect);
    assert.equal(f.calls.length, 6);
  });
}

test('profile approval retains an already committed file when the content checkpoint response fails', async (t) => {
  const f = fixture();
  t.after(() => f.close());
  f.failContentCheckpoint(true);
  assert.deepEqual(await f.approve(), {
    statusCode: 500, error: 'content checkpoint unavailable',
    cacheInvalidation: { ownerUserId: owner, sourceCatId: cat },
  });
  assert.equal(f.proposal.status, 'approving');
  assert.equal(readFileSync(f.writtenPath, 'utf8'), updated);
  f.failContentCheckpoint(false);
  const result = await f.approve();
  assert.ok('recovered' in result && result.recovered);
  assert.deepEqual(f.calls, [
    'claim', 'write:content', 'checkpoint:content', 'write:content:recovery', 'checkpoint:content',
    'write:provenance:recovery', 'checkpoint:provenance', 'finalize',
  ]);
});

test('profile approval resumes provenance without reapplying checkpointed content', async (t) => {
  const f = fixture('corpus');
  t.after(() => f.close());
  f.failProvenance(true);
  assert.deepEqual(await f.approve(), {
    statusCode: 503, error: 'corpus_approval_unavailable', recovery: 'retry_same_approval',
    cacheInvalidation: { ownerUserId: owner },
  });
  assert.equal(readFileSync(f.writtenPath, 'utf8'), updated);
  assert.deepEqual(await f.reject(), {
    statusCode: 409, error: 'Proposal status changed concurrently — retry reject', status: 'approving',
  });
  f.failProvenance(false);
  const result = await f.approve();
  assert.ok('recovered' in result && result.recovered);
  assert.deepEqual(f.calls, [
    'claim', 'write:content', 'checkpoint:content', 'write:provenance', 'reject',
    'write:provenance:recovery', 'checkpoint:provenance', 'finalize',
  ]);
});

test('profile approval denies a foreign owner or staged publication and rolls back a stale source', async (t) => {
  const f = fixture();
  t.after(() => f.close());
  f.asOwner('foreign');
  assert.deepEqual(await f.approve(), { statusCode: 403, error: 'Proposal does not belong to the current user' });
  f.asOwner(owner);
  f.proposal.publicationState = 'staged';
  const staged = await f.approve();
  assert.ok('code' in staged && staged.code === 'APPROVAL_PUBLICATION_NOT_ANCHORED');
  assert.deepEqual(f.decisions, []);
  f.proposal.publicationState = 'legacy_unanchored';
  writeFileSync(f.writtenPath, 'Other committed revision', 'utf8');
  assert.deepEqual(await f.approve(), {
    statusCode: 409, error: 'Primer changed since propose (optimistic lock); re-propose', status: 'stale',
  });
  assert.deepEqual(f.calls, ['claim', 'write:content', 'rollback']);
  assert.deepEqual(await f.reject(), { proposalId, status: 'rejected' });
  assert.deepEqual(await f.reject(), { proposalId, status: 'rejected', deduped: true });
  assert.equal(readFileSync(f.writtenPath, 'utf8'), 'Other committed revision');
});
