import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  captureCandidateIdSchema,
  peopleAbstainResultSchema,
  peopleDeferResultSchema,
  stageDeferredCaptureSchema,
  type MemoryPeopleDeferredCapturePort,
} from '@clowder-ai/plugin-memory-contract/people';
import { dispatchPeopleAbstain, dispatchPeopleDefer } from '../src/operations/people-deferred-capture.js';

test('ordinary defer binds owner source, dedupes by original ID and signals exact rollback only for a fresh stage', async () => {
  const owner = 'owner';
  const catId = 'cat-fixture';
  const threadId = 'origin-thread';
  const invocationId = 'invocation';
  const triggerMessageId = 'origin-message';
  let revoked = false;
  let recognized = true;
  const steps: string[] = [];
  const read = {
    async members() { return []; },
    async get() { return null; },
    async readProposalMessage({ messageId }: { messageId: string }) {
      assert.equal(messageId, triggerMessageId);
      if (revoked) return { status: 'unavailable' as const, reason: 'message_not_visible' as const };
      return { status: 'ready' as const, threadId, messageId, title: null, occurredAt: 5,
        content: 'Owner named Atlas.', quoteComments: [] };
    },
  };
  const source = { async assertCurrent() {},
    async caller() { return { userId: owner, viewer: { type: 'cat' as const, catId }, threadId, invocationId, triggerMessageId }; } };
  let postStageDrift = false;
  let outcome: 'created' | 'deduped' | 'already_proposed' = 'created';
  const key = 'captured-ordinary';
  const proposalId = captureCandidateIdSchema.parse('person_candidate_capture');
  const stableId = 'deferred_person_' + createHash('sha256').update([owner, catId, key].join('\0')).digest('hex').slice(0, 32);
  const port: MemoryPeopleDeferredCapturePort = {
    async stageDeferredCapture(value) {
      const { clientRequestId, receipt } = stageDeferredCaptureSchema.parse(value);
      assert.equal(receipt.receiptId, stableId);
      assert.equal(clientRequestId, key);
      assert.deepEqual(receipt.originMessageRef, { kind: 'message', threadId, messageId: triggerMessageId });
      assert.deepEqual(receipt.registryBinding, { kind: 'registered_entity', ref: 'atlas-entity' });
      assert.equal(receipt.state, 'deferred');
      assert.equal(receipt.sourceCoordinates?.length, 1);
      steps.push('staged');
      revoked = postStageDrift;
      return outcome === 'already_proposed' ? {
        outcome, proposalId,
      } : { outcome, receipt };
    },
    async abortDeferredCapture(request) {
      assert.equal(request.receiptId, stableId);
      assert.match(request.expectedRevision, /^sha256:[a-f0-9]{64}$/);
      steps.push('abort');
    },
  };
  const dispatch = () => dispatchPeopleDefer({
    resolveExactAlias: () => recognized ? [{
      type: 'person', entityId: 'atlas-entity', canonicalName: 'Atlas', matchedAlias: 'Atlas', provenance: [], sourceRevision: 'one',
    }] : [],
  }, source, read, port, {
    subject: 'Atlas', clientRequestId: key, sources: [{ kind: 'message', messageId: triggerMessageId }],
  }, 100).then(peopleDeferResultSchema.parse);
  assert.deepEqual(await dispatch(), { receiptId: stableId, status: 'deferred', deduped: false });
  outcome = 'already_proposed';
  assert.deepEqual(await dispatch(), { error: 'delta_already_proposed', proposalId });
  recognized = false;
  assert.deepEqual(await dispatch(), { error: 'known_person_not_available' });
  recognized = true;
  postStageDrift = true;
  outcome = 'deduped';
  assert.deepEqual(await dispatch(), { error: 'source_drift' });
  assert.deepEqual(steps, ['staged', 'staged', 'staged']);
  revoked = false;
  outcome = 'created';
  assert.deepEqual(await dispatch(), { error: 'source_drift' });
  assert.deepEqual(steps, ['staged', 'staged', 'staged', 'staged', 'abort']);

  assert.deepEqual(peopleAbstainResultSchema.parse(await dispatchPeopleAbstain(source, {
    reasonCode: 'insufficient_owner_evidence',
  })), { status: 'recorded' });
});
