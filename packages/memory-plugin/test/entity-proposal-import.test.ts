import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import type { PluginActionContext } from '@clowder-ai/plugin-sdk';
import { openWorkerEntityProposals } from '../src/operations/entity-owned-proposals.js';

test('F260 imports C2 Redis proposal identity and publication once without replacing a private decision', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'legacy-entity-proposals-'));
  const file = join(dir, 'legacy-entity-proposals.json');
  const db = new Database(':memory:');
  t.after(() => { db.close(); unlinkSync(file); rmdirSync(dir); });
  db.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  const actor: PluginActionContext = {
    userId: 'fixture-owner', catId: 'codex', threadId: 'origin-thread', invocationId: 'later-invocation',
    originTriggerMessageId: 'other-message', async assertCurrent() {},
  };
  const { userId, catId, threadId } = actor;
  const originRef = { kind: 'message', threadId, messageId: 'original-message' };
  const body = {
    entityId: 'concept:fixture', entityType: 'concept', canonicalName: 'Old title',
    aliases: ['Old alias'], stance: 'endorsed', visibilityScope: 'workspace', provenance: [{ source: 'historical' }],
    rationale: 'Synthetic historical reason', clientRequestId: 'staged-key',
  };
  const raw = {
    ...body, aliases: JSON.stringify(body.aliases), provenance: JSON.stringify(body.provenance),
    proposalId: 'ep-staged', status: 'pending', ownerUserId: userId, sourceCatId: catId,
    sourceThreadId: threadId, createdAt: '10', approvalOriginRef: JSON.stringify(originRef),
    publication: JSON.stringify({ state: 'staged', stagedAt: 10 }),
  };
  const oldSettled = {
    ...raw, proposalId: 'ep-settled', status: 'rejected', clientRequestId: 'settled-key',
    rejectedAt: '15', rejectedBy: userId, rejectionReason: 'old reason',
    publication: JSON.stringify({ state: 'anchored', envelope: {
      createdAt: 10, canonicalProposalId: 'ep-settled', sourceFeatureId: 'F260', ownerUserId: userId,
      requesterCatId: catId, originRef, approvalCardRef: { threadId, messageId: 'original-card-id' },
    } }),
  };
  const write = (proposals: Record<string, object>) => writeFileSync(file, JSON.stringify({
    v: 1, owners: [{ ownerUserId: userId, proposals,
      dedup: { ['entity-proposal-dedup:' + userId + '::staged-key']: 'ep-staged' } }],
  }));
  const firstSnapshot = { 'entity-proposal:ep-staged': raw, 'entity-proposal:ep-settled': oldSettled };
  write(firstSnapshot);

  const worker = openWorkerEntityProposals({ db, async runWrite<T>(work: () => T | Promise<T>) { return work(); } }, {
    async get(id) {
      assert.equal(id, 'original-message');
      return { id, userId, threadId, catId: null, content: 'Original', mentions: [], timestamp: 1, sourceRevision: '1' };
    },
    async send(draft) {
      assert.equal(draft.idempotencyKey, 'approval:F260:ep-staged');
      return { messageId: 'recovered-card', threadId };
    },
  });
  await worker.importHistorical(dir);
  assert.deepEqual(await worker.capture({ operation: 'entity.propose', input: body }, actor), {
    proposalId: 'ep-staged', status: 'pending', entityId: 'concept:fixture', recovered: true,
  });
  const page = await worker.readApprovalRecords({ kind: 'settled', featureId: 'F260' }, userId);
  const settled = page.records[0];
  assert.ok(settled.featureId === 'F260' && settled.proposal.publication?.state === 'anchored');
  assert.equal(settled.proposal.publication.envelope.approvalCardRef.messageId, 'original-card-id');
  assert.equal(settled.proposal.rejectionReason, 'old reason');

  const owned = db.prepare('SELECT proposal_json FROM memory_entity_proposals WHERE id=?').pluck();
  const committed = owned.get('ep-staged');
  await worker.importHistorical(dir);
  assert.equal(owned.get('ep-staged'), committed);
  write({ ...firstSnapshot,
    'entity-proposal:ep-new': { ...raw, proposalId: 'ep-new', clientRequestId: 'unseen' },
    'entity-proposal:ep-conflicting': { ...raw, proposalId: 'ep-conflicting', clientRequestId: 'staged-key' },
  });
  await assert.rejects(worker.importHistorical(dir), /legacy_entity_proposal_target_request_conflict/);
  assert.equal(owned.get('ep-new'), undefined);
  assert.equal(owned.get('ep-staged'), committed);
});