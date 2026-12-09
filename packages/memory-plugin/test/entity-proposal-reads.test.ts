import assert from 'node:assert/strict';
import test from 'node:test';
import type { PluginActionContext } from '@clowder-ai/plugin-sdk';
import Database from 'better-sqlite3';
import { entityProposalMatchResultSchema, entityProposalViewsSchema } from '@clowder-ai/plugin-memory-contract/proposals';
import { createWorkerEntityProposalRead } from '../src/operations/entity-proposal-reads.js';

test('F260 private reads project owner target rows and find exact candidate IDs', async (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE memory_entity_proposals (
      id TEXT PRIMARY KEY, owner_user_id TEXT NOT NULL, created_at INTEGER NOT NULL,
      proposal_json TEXT NOT NULL, decided_at INTEGER
    );
  `);
  const owner = 'synthetic-user';
  const entityId = 'concept:fixture';
  const row = {
    proposalId: 'z-pending', status: 'pending', entityId, entityType: 'concept', canonicalName: 'Fixture', aliases: ['Old Alias'],
    stance: 'endorsed', visibilityScope: 'workspace', rationale: 'An explicit historical claim', ownerUserId: owner,
    sourceCatId: 'codex', sourceThreadId: 'test-thread', createdAt: 250,
  };
  const rows = [
    row,
    { ...row, proposalId: 'a-tie' },
    { ...row, proposalId: 'a-private', visibilityScope: 'private:other-owner', entityId: 'concept:other', createdAt: 300 },
    { ...row, proposalId: 'a-foreign', ownerUserId: 'other-owner', createdAt: 350 },
    { ...row, proposalId: 'r-rejected', status: 'rejected', createdAt: 200, rejectionReason: 'Fixture rejection' },
  ];
  const insert = db.prepare('INSERT INTO memory_entity_proposals VALUES (?, ?, ?, ?, ?)');
  for (const proposal of rows)
    insert.run(proposal.proposalId, proposal.ownerUserId, proposal.createdAt, JSON.stringify(proposal), proposal.status === 'rejected' ? 500 : null);

  const read = createWorkerEntityProposalRead(db);
  const actor: PluginActionContext = {
    catId: 'user', userId: owner, threadId: 'default', invocationId: 'fixture', ownerAuthProvenance: 'strict',
    async assertCurrent() {},
  };
  const target = { operation: 'entity.proposals.by_target', input: { entityId } };
  const views = entityProposalViewsSchema.parse(await read(target, actor));
  assert.deepEqual(views.map(({ proposalId }) => proposalId), ['z-pending', 'a-tie', 'r-rejected']);
  assert.equal(views[2].rejectionReason, 'Fixture rejection');
  assert.equal(views[0].approvalState, 'legacy_unanchored');
  assert.equal(views[0].decisionEndpointBase, '/api/entity-proposals');
  assert.ok(!('ownerUserId' in views[0]));
  const exact = (phrase: string, state: 'pending' | 'rejected') =>
    read({ operation: 'entity.proposals.match', input: { phrase, state } }, actor).then(entityProposalMatchResultSchema.parse);
  assert.deepEqual(await exact(' Ｏｌｄ  Ａｌｉａｓ ', 'pending'), { proposalId: 'a-tie' });
  assert.deepEqual(await exact('Old Alias', 'rejected'), { proposalId: 'r-rejected' });
  assert.deepEqual(await exact('Old', 'pending'), { proposalId: null });
  await assert.rejects(read(target, { ...actor, catId: 'codex' }), /owner access denied/);
  await assert.rejects(read(target, { ...actor, ownerAuthProvenance: 'compatibility_fallback' }), /owner access denied/);
});