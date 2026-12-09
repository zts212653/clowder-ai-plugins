import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { PluginActionContext } from '@clowder-ai/plugin-sdk';
import Database from 'better-sqlite3';
import {
  entityProposalCaptureResultSchema,
  entityProposalDecisionResultSchema,
  memoryApprovalRecordPageSchema,
} from '@clowder-ai/plugin-memory-contract/proposals';
import { EntityRegistryStore } from '../src/entity/EntityRegistry.js';
import { openWorkerEntityProposals } from '../src/operations/entity-owned-proposals.js';

test('F260 owns proposal publication and makes approval atomic with the entity revision', async (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  const storage = { db, async runWrite<T>(work: () => T | Promise<T>) { return work(); } };
  const actor: PluginActionContext = {
    userId: 'fixture-owner', catId: 'codex', threadId: 'source-thread', invocationId: 'initial-invocation',
    originTriggerMessageId: 'source-message', async assertCurrent() {},
  };
  const owner: PluginActionContext = { ...actor, catId: 'user', ownerAuthProvenance: 'strict' };
  let loseAck = true;
  const worker = openWorkerEntityProposals(storage, {
    async get(id) {
      return {
        id, userId: 'scheduler', from: { kind: 'system' }, threadId: actor.threadId, catId: null, content: 'Test source',
        mentions: [], timestamp: 100, sourceRevision: '1',
      };
    },
    async send(draft) {
      assert.match(draft.idempotencyKey, /^approval:F260:ep-/);
      assert.equal(draft.threadId, actor.threadId);
      if (loseAck) throw new Error('lost acknowledgment');
      return { messageId: 'approval-card', threadId: actor.threadId };
    },
  }, () => 200);
  const capture = (caller = actor) => worker.capture({
    operation: 'entity.propose',
    input: {
      entityId: 'concept:fixture', canonicalName: 'Fixture Entity', entityType: 'concept', aliases: ['Fixture Alias'],
      stance: 'endorsed', visibilityScope: 'workspace', rationale: 'A proposal', clientRequestId: 'capture-test',
      provenance: [{ source: 'conversation', anchor: 'test-anchor' }],
    },
  }, caller).then(entityProposalCaptureResultSchema.parse);

  await assert.rejects(capture(), /lost acknowledgment/);
  const pending = memoryApprovalRecordPageSchema.parse(await worker.readApprovalRecords({
    featureId: 'F260', kind: 'pending',
  }, actor.userId)).records[0];
  assert.ok(pending?.featureId === 'F260');
  const { proposalId } = pending.proposal;
  const approve = (caller = owner, decidedAt = 300) => worker.decide({
    operation: 'entity.proposal.decide', input: { proposalId, action: 'approve', decidedAt },
  }, caller).then(entityProposalDecisionResultSchema.parse);
  const forbidden = await approve({ ...owner, ownerAuthProvenance: 'unknown' });
  assert.equal(forbidden.status, 403);
  const staged = await approve();
  assert.ok('code' in staged);
  assert.equal(staged.code, 'APPROVAL_PUBLICATION_NOT_ANCHORED');

  loseAck = false;
  assert.deepEqual(await capture({ ...actor, invocationId: 'retry' }), {
    proposalId, status: 'pending', entityId: 'concept:fixture', recovered: true,
  });
  const approval = memoryApprovalRecordPageSchema.parse(await worker.readApprovalRecords({
    featureId: 'F260', kind: 'decision', proposalId,
  }, actor.userId)).records[0];
  assert.ok(approval?.featureId === 'F260' && approval.proposal.publication?.state === 'anchored');
  assert.deepEqual(approval.proposal.publication.envelope.originRef, {
    kind: 'message', threadId: actor.threadId, messageId: actor.originTriggerMessageId,
  });
  assert.deepEqual(approval.proposal.publication.envelope.approvalCardRef, {
    threadId: actor.threadId, messageId: 'approval-card',
  });

  db.exec(`
    CREATE TRIGGER fail_entity_history BEFORE UPDATE OF decided_at ON memory_entity_proposals
    WHEN NEW.decided_at IS NOT NULL BEGIN SELECT RAISE(ABORT, 'fixture'); END;
  `);
  assert.equal((await approve()).status, 500);
  const registry = new EntityRegistryStore(db);
  assert.equal(registry.get('concept:fixture'), null);
  db.exec('DROP TRIGGER fail_entity_history');
  const accepted = { proposalId, status: 'approved', entityId: 'concept:fixture' };
  assert.deepEqual(await approve(), accepted);
  assert.deepEqual(await approve(), accepted);
  assert.equal((await approve(owner, 301)).status, 409);
  assert.equal(db.prepare('SELECT count(*) FROM entity_revision_events WHERE proposal_id=?').pluck().get(proposalId), 1);
});