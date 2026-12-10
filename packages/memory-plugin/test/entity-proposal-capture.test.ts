import assert from 'node:assert/strict';
import test from 'node:test';
import {
  type EntityProposalCaptureInput,
  type EntityProposalCaptureRecord,
  type MemoryEntityProposalCapturePort,
  entityProposalCaptureInputSchema,
  entityProposalCaptureResultSchema,
} from '@clowder-ai/plugin-memory-contract/proposals';
import { dispatchEntityProposalCapture } from '../src/operations/entity-proposal-capture.js';

const proposalId = 'ep-100-fixture';
const userId = 'owner';
const pendingThread = 'proposal-thread';
const input = {
  entityId: 'concept:ingress',
  entityType: 'concept',
  canonicalName: 'Ingress',
  aliases: ['Gate', 'Entry'],
  stance: 'endorsed',
  visibilityScope: 'workspace',
  provenance: [{ source: 'chat', threadId: 'original-thread', messageIds: ['original-message'] }],
  rationale: 'Keep the original trace',
  clientRequestId: 'capture-key',
} satisfies EntityProposalCaptureInput;
const projection = { proposalId, status: 'pending', entityId: input.entityId };

function fixture() {
  const calls: string[] = [];
  const initial = (publicationState: 'staged' | 'anchored'): EntityProposalCaptureRecord => ({
    ...projection,
    status: 'pending',
    entityType: input.entityType,
    canonicalName: input.canonicalName,
    aliases: input.aliases,
    stance: input.stance,
    visibilityScope: input.visibilityScope,
    provenance: input.provenance,
    rationale: input.rationale,
    ownerUserId: userId,
    sourceCatId: 'clerk',
    sourceThreadId: pendingThread,
    publicationState,
  });
  const control = {
    threadId: pendingThread,
    reserved: false,
    stageFails: false,
    loseAcknowledgement: false,
    originEligible: true,
    raced: undefined as 'missing' | 'staged' | 'anchored' | undefined,
    proposal: undefined as EntityProposalCaptureRecord | undefined,
    cardsAppended: 0,
  };
  const port: MemoryEntityProposalCapturePort = {
    async lookupEntityCapture() {
      calls.push('lookup');
      return control.reserved ? proposalId : null;
    },
    async reserveEntityCapture() {
      calls.push('reserve');
      control.reserved = true;
      const { raced } = control;
      if (raced === 'staged' || raced === 'anchored') control.proposal = initial(raced);
      if (raced === 'anchored') control.cardsAppended = 1;
      return { proposalId, reserved: raced === undefined };
    },
    async readEntityCapture(reference) {
      calls.push('read');
      assert.deepEqual(reference, { proposalId });
      return control.proposal
        ? { status: 'owned', proposal: structuredClone(control.proposal) }
        : { status: 'missing' };
    },
    async createEntityCapture(reference) {
      calls.push('create');
      assert.deepEqual(reference, { proposalId });
      if (control.stageFails) throw new Error('Create unavailable');
      control.proposal = initial('staged');
      return structuredClone(control.proposal);
    },
    async releaseEntityCapture(reference) {
      calls.push('release');
      assert.deepEqual(reference, { proposalId });
      if (!control.proposal) control.reserved = false;
    },
    async isEntityCaptureOriginCurrent(reference) {
      calls.push('origin');
      assert.deepEqual(reference, { proposalId });
      return control.originEligible;
    },
    async publishEntityCapture(reference) {
      calls.push('publish');
      assert.deepEqual(reference, { proposalId });
      assert.ok(control.proposal);
      if (control.cardsAppended === 0) control.cardsAppended++;
      if (control.loseAcknowledgement) throw new Error('Publication acknowledgement lost');
      control.proposal.publicationState = 'anchored';
    },
  };
  return {
    calls,
    control,
    run: async (next: EntityProposalCaptureInput = input) =>
      entityProposalCaptureResultSchema.parse(
        await dispatchEntityProposalCapture(
          {
            async caller() {
              return {
                userId,
                viewer: { type: 'cat', catId: 'clerk' },
                threadId: control.threadId,
                invocationId: 'new-callback',
              };
            },
            async assertCurrent() {},
          },
          port,
          { operation: 'entity.propose', input: next },
        ),
      ),
  };
}

test('F260 preserves exact proposal input, staged origin replay and the anchored card visibility check', async () => {
  assert.deepEqual(
    entityProposalCaptureInputSchema.parse({
      ...input,
      extra: 7,
      provenance: [{ ...input.provenance[0], preview: 'stripped' }],
    }),
    input,
  );
  assert.equal(
    entityProposalCaptureInputSchema.safeParse({ ...input, visibilityScope: 'private:owner' }).success,
    false,
  );

  const { calls, control, run } = fixture();
  control.stageFails = true;
  await assert.rejects(run, /Create unavailable/);
  assert.deepEqual(calls.splice(0), ['lookup', 'reserve', 'create', 'release']);
  assert.equal(control.reserved, false);
  control.stageFails = false;
  control.loseAcknowledgement = true;
  await assert.rejects(run, /Publication acknowledgement lost/);
  assert.deepEqual(calls.splice(0), ['lookup', 'reserve', 'create', 'publish']);
  assert.equal(control.reserved, true);
  assert.equal(control.proposal?.publicationState, 'staged');

  control.threadId = 'same-owner-different-thread';
  assert.deepEqual(await run(), {
    statusCode: 409,
    error: 'Staged proposal recovery must run in its original thread',
    status: 'origin_thread_required',
    sourceThreadId: pendingThread,
  });
  assert.deepEqual(calls.splice(0), ['lookup', 'read']);
  control.threadId = pendingThread;
  assert.deepEqual(await run({ ...input, aliases: ['Entry', 'Gate'] }), {
    statusCode: 409,
    error: 'client_request_conflict',
  });
  assert.deepEqual(calls.splice(0), ['lookup', 'read']);
  control.loseAcknowledgement = false;
  assert.deepEqual(await run(), { ...projection, recovered: true });
  assert.deepEqual(calls.splice(0), ['lookup', 'read', 'origin', 'publish']);
  assert.deepEqual(await run(), { ...projection, deduped: true });
  assert.deepEqual(calls.splice(0), ['lookup', 'read', 'origin', 'publish']);
  assert.equal(control.cardsAppended, 1);
  control.originEligible = false;
  assert.deepEqual(await run(), { statusCode: 409, error: 'origin_not_eligible' });
  assert.deepEqual(calls, ['lookup', 'read', 'origin']);
});

test('F260 reservation loser retains the distinct empty, staged and anchored outcomes', async () => {
  const missing = fixture();
  missing.control.raced = 'missing';
  assert.deepEqual(await missing.run(), {
    statusCode: 503,
    error: 'Proposal reservation in-flight by a concurrent request; retry shortly',
    status: 'retryable',
    retryAfter: 1,
  });
  assert.deepEqual(missing.calls, ['lookup', 'reserve', 'read']);

  const staged = fixture();
  staged.control.raced = 'staged';
  assert.deepEqual(await staged.run(), {
    statusCode: 503,
    error: 'Proposal publication is still in-flight; retry shortly',
    status: 'retryable',
    retryAfter: 1,
  });
  assert.deepEqual(staged.calls.splice(0), ['lookup', 'reserve', 'read', 'origin']);
  assert.deepEqual(await staged.run(), { ...projection, recovered: true });
  assert.deepEqual(staged.calls, ['lookup', 'read', 'origin', 'publish']);

  const anchored = fixture();
  anchored.control.raced = 'anchored';
  assert.deepEqual(await anchored.run(), { ...projection, deduped: true });
  assert.deepEqual(anchored.calls, ['lookup', 'reserve', 'read', 'origin', 'publish']);
  assert.equal(anchored.control.cardsAppended, 1);
});
