import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import Database from 'better-sqlite3';
import { entityProposalDecisionResultSchema, type EntityProposalRecord, type MemoryEntityProposalPort } from '@clowder-ai/plugin-memory-contract/proposals';
import { createEntityProposalDispatch } from '../src/operations/entity-proposal-decisions.js';
import { EntityRegistryStore } from '../src/entity/EntityRegistry.js';

test('F260 replays an exactly bound approval effect without registering the entity twice', async (t) => {
  const db = new Database(':memory:');
  db.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  t.after(() => db.close());
  const owner = 'owner';
  const entityId = 'concept:known';
  const proposalId = 'entity-proposal-1';
  let proposal: EntityProposalRecord = {
    proposalId, status: 'pending', entityId, entityType: 'concept', canonicalName: 'Candidate', aliases: ['Alternative'],
    stance: 'endorsed', visibilityScope: 'private:owner', provenance: [], rationale: 'A known concept discussed in the private room.',
    ownerUserId: owner, sourceThreadId: 'original-room', publicationState: 'anchored',
  };
  const registry = new EntityRegistryStore(db);
  const journal: string[] = [];
  let announced = false;
  const native: MemoryEntityProposalPort = {
    async readEntityProposal() { return { status: 'owned', proposal }; },
    async changeEntityProposal(step) {
      journal.push(step.action);
      assert.equal(step.proposalId, proposalId);
      assert.equal(step.decidedAt, 301);
      if (step.action === 'claim') {
        proposal = { ...proposal, status: 'approved', approvalAttempt: { decidedAt: step.decidedAt, fingerprint: step.decisionFingerprint } };
      } else if (step.action === 'announce') {
        assert.equal(step.decisionFingerprint, proposal.approvalAttempt?.fingerprint);
        assert.equal(step.effectProof, registry.proposalEffectProof(entityId, proposalId, owner));
        if (!announced) return null;
      } else {
        assert.fail('unexpected operation ' + step.action);
      }
      return proposal;
    },
  };
  const dispatch = createEntityProposalDispatch({ db, async runWrite(work) { return work(); } }, {
    async caller() { return { userId: owner, viewer: { type: 'user' }, invocationId: 'owner-action', threadId: '' }; },
    async assertCurrent() {},
  }, native);
  const approve = (decidedAt = 301) => dispatch({
    operation: 'entity.proposal.decide', input: { action: 'approve', proposalId, decidedAt },
  }).then(entityProposalDecisionResultSchema.parse);
  assert.equal((await approve()).status, 409);
  const registered = registry.get(entityId);
  assert.equal(registered?.visibilityScope, 'private:owner');
  assert.deepEqual(registered?.provenance.map(({ source, anchor }) => [source, anchor]),
    [['proposal', proposalId], ['callback-thread', 'original-room']]);
  const first = registry.proposalEffectProof(entityId, proposalId, owner);
  assert.match(first ?? '', /^entity-revision:[1-9]\d*$/);
  assert.deepEqual(await approve(302), { status: 409, error: 'Proposal already approved', proposalStatus: 'approved' });
  announced = true;
  assert.deepEqual(await approve(), { proposalId, status: 'approved', entityId });
  assert.equal(registry.proposalEffectProof(entityId, proposalId, owner), first);
  const history = db.prepare("SELECT count(*) FROM entity_revision_events WHERE proposal_id = ?").pluck().get(proposalId);
  assert.equal(history, 1);
  assert.deepEqual(journal, ['claim', 'announce', 'announce']);
});

test('F260 rolls back a conflicting entity and preserves the exact approval conflict', async (t) => {
  const db = new Database(':memory:');
  db.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  t.after(() => db.close());
  const registry = new EntityRegistryStore(db);
  registry.upsert([{ entityId: 'concept:existing', type: 'concept', canonicalName: 'Shared canonical', aliases: [],
    provenance: [], stance: 'endorsed', visibilityScope: 'workspace', status: 'active', updatedAt: new Date(0).toISOString() }]);
  const owner = 'owner';
  let proposal: EntityProposalRecord = {
    proposalId: 'entity-proposal-conflict', status: 'pending', entityId: 'concept:incoming', entityType: 'concept',
    canonicalName: 'Shared canonical', aliases: [], stance: 'endorsed', visibilityScope: 'workspace', provenance: [],
    rationale: 'Conflicting proposal', ownerUserId: owner, sourceThreadId: 'thread', publicationState: 'anchored',
  };
  const steps: string[] = [];
  const dispatch = createEntityProposalDispatch({ db, async runWrite(work) { return work(); } }, {
    async caller() { return { userId: owner, viewer: { type: 'user' }, invocationId: 'owner-action', threadId: '' }; },
    async assertCurrent() {},
  }, {
    async readEntityProposal() { return { status: 'owned', proposal }; },
    async changeEntityProposal(step) {
      steps.push(step.action);
      if (step.action === 'claim') proposal = { ...proposal, status: 'approved' };
      if (step.action === 'rollback') proposal = { ...proposal, status: 'pending' };
      return proposal;
    },
  });
  const result = entityProposalDecisionResultSchema.parse(await dispatch({
    operation: 'entity.proposal.decide', input: { action: 'approve', proposalId: proposal.proposalId, decidedAt: 101 },
  }));
  assert.ok('error' in result);
  assert.equal(result.error, 'entity_surface_conflict');
  assert.deepEqual(result.conflictingEntityIds, ['concept:existing']);
  assert.deepEqual(steps, ['claim', 'rollback']);
  assert.equal(proposal.status, 'pending');
  assert.equal(registry.get('concept:incoming'), null);
});
