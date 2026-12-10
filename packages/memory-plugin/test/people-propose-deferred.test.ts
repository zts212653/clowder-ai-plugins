import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import Database from 'better-sqlite3';
import {
  deferredPersonMemoryReceiptSchema,
  peopleProposeResultSchema,
  peoplePublicationMutationSchema,
  type MemoryPeopleLegacyReadPort,
  type MemoryPeoplePublicationPort,
} from '@clowder-ai/plugin-memory-contract/people';
import { dispatchPeopleProposal } from '../src/operations/people-propose.js';
import { personMemoryDeltaFingerprint } from '../src/people/person-memory-delta-lineage.js';
import { digestPersonMemorySourceMaterial } from '../src/people/person-memory-owner-source-provenance.js';

test('F276 renews only the admitted deferred claim, then settles its source and approval card in the original thread', async (t) => {
  const db = new Database(':memory:');
  db.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  t.after(() => db.close());
  const ownerUserId = 'owner';
  const catId = 'daily-clerk';
  const threadId = 'processing-thread';
  const processingMessageId = 'processing-message';
  const personId = 'person_fixture';
  const origin = { kind: 'message' as const, threadId: 'original-thread', messageId: 'original-message' };
  const body = 'Atlas works on reliability.';
  const resolvedDigest = digestPersonMemorySourceMaterial(body);
  const registryBinding = { kind: 'registered_person' as const, ref: personId };
  const sourceCoordinates = [{ kind: 'message' as const, sourceRef: origin, resolvedDigest }];
  const fingerprint = personMemoryDeltaFingerprint(registryBinding, sourceCoordinates);
  const receiptId = 'deferred_person_' + 'a'.repeat(32);
  const person = { displayName: 'Atlas', privateAliases: ['Atlas'] };
  let processorInvocationId = 'processing-old';
  let claimId = 'old-claim';
  let loseWitness = true;
  let allowOrigin = true;
  let candidate: string | null = null;
  const steps: string[] = [];

  const read: MemoryPeopleLegacyReadPort = {
    async caller() { return { kind: 'invocation', userId: ownerUserId, threadId, catId, invocationId: processorInvocationId }; },
    async readRequestDigest() { return null; },
    async members() { return []; },
    async get({ family, id }) {
      if (family === 'person') {
        assert.equal(id, personId);
        return JSON.stringify({
          ...person, personId, ownerUserId, createdAt: 1, status: 'active',
          materializedBy: { kind: 'card_approval', draftId: 'person_draft_fixture', candidateId: 'person_candidate_fixture', authorizedAt: 1 },
          sourceRefs: [origin],
        });
      }
      assert.equal(family, 'candidate');
      return candidate;
    },
    async readProposalMessage({ messageId }) {
      assert.equal(messageId, origin.messageId);
      if (!allowOrigin) return { status: 'unavailable', reason: 'message_not_visible' };
      return { status: 'ready', threadId: origin.threadId, messageId, title: 'Original', occurredAt: 1, content: body, quoteComments: [] };
    },
  };
  const ingress: MemoryPeoplePublicationPort = {
    async ownerDisplayName() { return 'Owner'; },
    async bindDeferredReceipt(request) {
      assert.deepEqual(request, { receiptId, claimId });
      steps.push('bind');
      return deferredPersonMemoryReceiptSchema.parse({
        receiptId, ownerUserId, requesterCatId: 'requester', invocationId: 'origin-turn',
        originMessageRef: origin, subject: 'Atlas', normalizedSubject: 'atlas', registryBinding, sourceCoordinates,
        sourceBundleDigest: resolvedDigest, dedupeHash: fingerprint, state: 'claimed', claimUntil: Date.now() + 6000,
        claimId, processorCatId: catId, processingThreadId: threadId, processingMessageId, processorInvocationId,
        retention: 'owner_controlled_no_ttl', createdAt: 2, updatedAt: 7,
      });
    },
    async prepareApprovalWitness(request) {
      steps.push('witness');
      assert.deepEqual(request.originRef, origin);
      if (loseWitness) throw new Error('witness offline');
      return { status: 'prepared', envelope: {
        canonicalProposalId: request.proposalId, ownerUserId, requesterCatId: catId, sourceFeatureId: 'F276',
        originRef: origin, approvalCardRef: { threadId: origin.threadId, messageId: 'approval-card' }, createdAt: request.createdAt,
      } };
    },
    async finishApprovalWitness() { steps.push('fanout'); },
  };
  const run = () => dispatchPeopleProposal({
    db, read, ingress, source: { async assertCurrent() {},
      async caller() {
        return { userId: ownerUserId, threadId, viewer: { type: 'cat' as const, catId },
          invocationId: processorInvocationId, triggerMessageId: processingMessageId };
      },
    },
    async changePublication(input) {
      const plan = peoplePublicationMutationSchema.parse(input);
      steps.push(plan.kind);
      if (plan.kind === 'stage') {
        assert.equal(candidate, null);
        candidate = plan.candidateRaw;
        assert.equal(JSON.parse(candidate).deferredReceiptProcessorInvocationId, 'processing-old');
        return 'STAGED';
      }
      assert.equal(plan.expectedCandidateRaw, candidate);
      if (plan.kind === 'renew_deferred') {
        assert.equal(plan.previousClaimId, 'old-claim');
        assert.equal(plan.nextClaimId, 'new-claim');
        assert.equal(plan.processorInvocationId, 'processing-new');
        candidate = plan.renewedCandidateRaw;
        return 'RENEWED';
      }
      assert.ok(plan.kind === 'anchor' && plan.mutation?.kind === 'deferred');
      assert.equal(plan.mutation.claimId, 'new-claim');
      assert.equal(plan.mutation.terminalReceipt.proposalId, plan.proposalId);
      assert.equal(plan.mutation.terminalReceipt.originMessageRef, undefined);
      assert.deepEqual(plan.mutation.registryBinding, registryBinding);
      assert.equal(plan.envelope.approvalCardRef.threadId, origin.threadId);
      candidate = plan.anchoredCandidateRaw;
      assert.equal(JSON.parse(candidate).deferredReceiptClaimId, undefined);
      assert.equal(JSON.parse(candidate).deferredReceiptProcessorInvocationId, undefined);
      return 'ANCHORED';
    },
  }, {
    person, targetPersonId: personId, sourceMessageId: origin.messageId,
    claims: [{ normalizedDraft: body, sourceRole: 'owner_explicit', evidenceExcerpt: body,
      payload: { kind: 'reported_fact', predicate: 'team', value: 'Reliability', assertedBy: 'owner' } }],
    deferredReceipt: { receiptId, claimId }, clientRequestId: 'stable-proposal',
  });
  await assert.rejects(run(), /witness offline/);
  assert.deepEqual(steps, ['bind', 'stage', 'witness']);
  assert.ok(candidate);
  claimId = 'new-claim';
  processorInvocationId = 'processing-new';
  loseWitness = false;
  const result = peopleProposeResultSchema.parse(await run());
  assert.ok('messageId' in result && result.messageId === 'approval-card' && result.deduped);
  assert.deepEqual(steps, ['bind', 'stage', 'witness', 'bind', 'renew_deferred', 'witness', 'anchor', 'fanout']);
  allowOrigin = false;
  const revoked = await run();
  assert.ok('error' in revoked);
  assert.equal(steps.at(-1), 'fanout');
});
