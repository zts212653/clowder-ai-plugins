import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  TASTE_DECISION_FIELDS, type MemoryTasteProposalPort, type TasteProposalRecord, tasteProposalDecideResultSchema,
  tasteProposalPreviewResultSchema,
} from '@clowder-ai/plugin-memory-contract/proposals';
import { createTasteProposalDispatch } from '../src/operations/taste-proposal-decisions.js';

test('F221 approves only the exact public witness and reuses the durable publication checkpoint on retry', async () => {
  const proposalId = 'taste-fixture';
  const owner = 'owner-fixture';
  let userId = owner;
  let allowedSource = true;
  let finalizeComplete = false;
  let writes = 0;
  let proposal: TasteProposalRecord = {
    id: proposalId, userId: owner, catId: 'cat', threadId: 'thread', scene: 'Scene', quote: 'Exact owner quote',
    tags: ['taste'], dimension: 'creative-craft', privacy: 'public', createdAt: 18, status: 'pending',
    publicationState: 'anchored',
  };
  const fields = {
    id: proposalId, userId: owner, catId: 'cat', threadId: 'thread', sourceMessageId: 'origin',
    scene: proposal.scene, quote: proposal.quote, resolvedQuotes: '', takeaway: '', tags: JSON.stringify(proposal.tags),
    dimension: proposal.dimension, privacy: proposal.privacy, createdAt: String(proposal.createdAt),
    approvalOriginRef: '{"kind":"message","threadId":"thread","messageId":"origin"}', correctionTarget: '',
    publication: '{"state":"anchored","envelope":{"canonicalProposalId":"taste-fixture"}}',
  };
  const digest = createHash('sha256').update(JSON.stringify(TASTE_DECISION_FIELDS.map((name) => [name, fields[name]]))).digest('hex');
  const operations: string[] = [];
  const port: MemoryTasteProposalPort = {
    async readTasteProposal() { return { status: 'owned', proposal, snapshotFields: fields }; },
    async tasteOriginCurrent(request) { assert.deepEqual(request, { proposalId }); return allowedSource; },
    async changeTasteProposal(step) {
      operations.push(step.action);
      assert.equal(step.proposalId, proposalId);
      assert.equal(step.decidedAt, 400);
      if (step.action === 'claim') {
        assert.equal(step.expected?.digest, digest);
        assert.equal(proposal.status, 'pending');
        proposal = { ...proposal, status: 'approving', approvedBy: owner, decisionDigest: digest };
      } else if (step.action === 'record_proof') {
        assert.equal(step.expected.digest, digest);
      } else if (step.action === 'checkpoint') {
        assert.equal(step.vignettePath, 'docs/taste/vignettes/fixture.md');
        proposal = { ...proposal, vignetteSlug: step.vignetteSlug, vignettePath: step.vignettePath };
      } else if (step.action === 'finalize') {
        if (!finalizeComplete) return null;
        proposal = { ...proposal, status: 'approved' };
      } else {
        assert.fail('unexpected journal operation ' + step.action);
      }
      return proposal;
    },
  };
  const dispatch = createTasteProposalDispatch({
    async caller() { return { userId, viewer: { type: 'user' }, threadId: '', invocationId: 'owner' }; },
    async assertCurrent() {},
  }, port, async (current) => {
    writes++;
    assert.match(current.decisionDigest ?? '', /^[a-f0-9]{64}$/);
    assert.equal(current.approvedBy, owner);
    return { status: 'written', slug: 'fixture', path: 'docs/taste/vignettes/fixture.md' };
  });
  const preview = tasteProposalPreviewResultSchema.parse(await dispatch({ operation: 'taste.proposal.preview', input: { proposalId } }));
  assert.deepEqual(preview, { proposalId, ownerUserId: owner, fields, digest });
  const approve = (decisionDigest = digest) => dispatch({
    operation: 'taste.proposal.decide', input: { proposalId, decidedAt: 400, action: 'approve', decisionDigest },
  }).then(tasteProposalDecideResultSchema.parse);

  userId = 'other';
  const foreign = await approve();
  assert.ok('error' in foreign && foreign.status === 403);
  userId = owner;
  const changed = await approve('0'.repeat(64));
  assert.ok('code' in changed && changed.code === 'decision_changed');
  allowedSource = false;
  const revoked = await approve();
  assert.ok('code' in revoked && revoked.code === 'origin_not_eligible');
  assert.deepEqual(operations, []);
  allowedSource = true;
  assert.equal((await approve()).status, 409);
  assert.deepEqual(operations, ['claim', 'checkpoint', 'finalize']);
  assert.equal(writes, 1);
  finalizeComplete = true;
  const confirmed = await approve();
  assert.deepEqual(confirmed, { proposalId, status: 'approved', vignettePath: 'docs/taste/vignettes/fixture.md',
    recovered: true, publicIndexProjection: true });
  assert.deepEqual(operations, ['claim', 'checkpoint', 'finalize', 'record_proof', 'finalize']);
  assert.deepEqual(await approve(), { ...confirmed, recovered: false });
  assert.equal(writes, 1);
});

test('F221 accepts legacy sensitive rejection and keeps staged proposals outside decision CAS', async () => {
  const proposalId = 'taste-private';
  const owner = 'owner';
  let publicationState: TasteProposalRecord['publicationState'] = 'staged';
  let writes = 0;
  const proposal: TasteProposalRecord = {
    id: proposalId, userId: owner, catId: 'cat', threadId: 'thread', scene: 'Scene', quote: 'Quote', tags: [],
    dimension: 'creative-craft', privacy: 'sensitive', createdAt: 0, status: 'pending',
  };
  const dispatch = createTasteProposalDispatch({
    async caller() { return { userId: owner, viewer: { type: 'user' }, threadId: '', invocationId: 'owner' }; },
    async assertCurrent() {},
  }, {
    async readTasteProposal() { return { status: 'owned', proposal: { ...proposal, publicationState } }; },
    async tasteOriginCurrent() { throw new Error('reject does not reopen the source'); },
    async changeTasteProposal(command) {
      writes++;
      assert.deepEqual(command, { proposalId, decidedAt: 5, action: 'reject', rejectionReason: 'No reason provided' });
      return { ...proposal, status: 'rejected' };
    },
  });
  const reject = () => dispatch({ operation: 'taste.proposal.decide', input: { action: 'reject', proposalId, decidedAt: 5 } });
  const denied = await reject();
  assert.ok('code' in denied && denied.code === 'APPROVAL_PUBLICATION_NOT_ANCHORED');
  assert.equal(writes, 0);
  publicationState = 'legacy_unanchored';
  assert.deepEqual(await reject(), { proposalId, status: 'rejected' });
  assert.equal(writes, 1);
});
