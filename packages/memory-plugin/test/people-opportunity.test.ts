import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  type MemoryPeopleDeferredCapturePort,
  type MemoryPeopleLegacyReadPort,
  type MemoryPeopleOpportunityPort,
  type MemoryPeoplePublicationPort,
  type PeopleOpportunityDispositionResult,
  type PeoplePublicationMutation,
  deferredPersonMemoryReceiptSchema,
  peopleAbstainResultSchema,
  peopleDeferResultSchema,
  peopleDeferredActionResultSchema,
  peopleProposeResultSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import Database from 'better-sqlite3';
import { dispatchPeopleDeferredDispose } from '../src/operations/people-deferred-actions.js';
import { dispatchPeopleAbstain, dispatchPeopleDefer } from '../src/operations/people-deferred-capture.js';
import { dispatchPeopleProposal } from '../src/operations/people-propose.js';
import { admitPeopleOpportunity } from '../src/people/person-memory-write-opportunity.js';

const owner = 'owner';
const catId = 'cat';
const threadId = 'thread';
const invocationId = 'invocation';
const trigger = 'source';
const proofRef = 'exact-native-proof';
const ref = {
  opportunityId: 'write_opp_' + 'a'.repeat(32),
  dedupeLineage: 'write_lineage_' + 'b'.repeat(32),
  generation: 1,
};
const shape = {
  v: 1 as const,
  ownerUserId: owner,
  invocationId,
  threadId,
  consumerCatId: catId,
  eligibleAt: 100,
  expiresAt: 500,
  presentedAt: 200,
  reflexId: 'asr-person-memory' as const,
  reflexVersion: 1 as const,
  rearmPredicate: 'next_eligible_owner_context_after_defer' as const,
  destinationProposalContract: 'F276.CaptureCandidate.v1' as const,
  sourceRefs: [
    {
      artifactId: 'media',
      sourceRevision: 'sha256:' + 'c'.repeat(64),
      attributionRevision: 'sha256:' + 'd'.repeat(64),
      segmentStart: 0,
      segmentEnd: 1,
    },
  ],
};
const source = {
  async caller() {
    return {
      userId: owner,
      viewer: { type: 'cat' as const, catId },
      threadId,
      invocationId,
      triggerMessageId: trigger,
    };
  },
  async assertCurrent() {},
};

function witness(events: string[]) {
  let terminal: PeopleOpportunityDispositionResult = { status: 'recorded' };
  let invocation = invocationId;
  const native: MemoryPeopleOpportunityPort = {
    async bindOpportunity({ kind, ref: supplied }) {
      events.push('bind:' + kind);
      if (!supplied) return { status: 'rejected', reason: 'write_opportunity_ref_required' };
      return {
        status: 'resolved',
        proofRef,
        recordedAt: 300,
        record: { ...shape, ...supplied, invocationId: invocation },
      };
    },
    async recordOpportunityDisposition(command) {
      assert.equal(command.proofRef, proofRef);
      events.push('settle:' + command.kind);
      return terminal;
    },
    async invalidateOpportunity(input) {
      assert.equal(input.proofRef, proofRef);
      events.push('invalidate');
      return true;
    },
  };
  return {
    native,
    setTerminal: (value: PeopleOpportunityDispositionResult) => {
      terminal = value;
    },
    changeInvocation: () => {
      invocation = 'foreign';
    },
  };
}

test('F296 abstention requires exact delivered ref and records the native terminal action only after positive proof', async () => {
  const events: string[] = [];
  const f = witness(events);
  const run = (writeOpportunityRef?: typeof ref) =>
    dispatchPeopleAbstain(
      source,
      { reasonCode: 'insufficient_owner_evidence', ...(writeOpportunityRef ? { writeOpportunityRef } : {}) },
      f.native,
    ).then(peopleAbstainResultSchema.parse);
  assert.deepEqual(await run(), { error: 'write_opportunity_ref_rejected', reason: 'write_opportunity_ref_required' });
  assert.deepEqual(await run(ref), { status: 'recorded' });
  f.changeInvocation();
  assert.deepEqual(await run(ref), { error: 'write_opportunity_ref_rejected', reason: 'lineage_mismatch' });
  assert.deepEqual(events, ['bind:abstain', 'bind:abstain', 'settle:abstain', 'bind:abstain']);
});

test('F296 proposal closes the exact durable staged lineage before a card and aborts only new conflicted stages', async (t) => {
  const db = new Database(':memory:');
  db.exec(readFileSync(new URL('./fixtures/compatible-evidence-v84.sql', import.meta.url), 'utf8'));
  t.after(() => db.close());
  const events: string[] = [];
  const f = witness(events);
  let candidate: string | null = null;
  const read: MemoryPeopleLegacyReadPort = {
    async caller() {
      return { kind: 'invocation', userId: owner, invocationId, threadId, catId };
    },
    async get() {
      return candidate;
    },
    async members() {
      return [];
    },
    async readRequestDigest() {
      return null;
    },
    async readProposalMessage({ messageId }) {
      return {
        status: 'ready',
        threadId,
        messageId,
        title: null,
        occurredAt: 1,
        content: 'Atlas works on reliability.',
        quoteComments: [],
      };
    },
  };
  const ingress: MemoryPeoplePublicationPort = {
    async ownerDisplayName() {
      return 'Owner';
    },
    async prepareApprovalWitness(input) {
      assert.ok(candidate);
      assert.equal(JSON.parse(candidate).writeOpportunityLineage.opportunityId, ref.opportunityId);
      assert.equal(events.at(-1), 'settle:propose');
      events.push('witness');
      return {
        status: 'prepared',
        envelope: {
          canonicalProposalId: input.proposalId,
          sourceFeatureId: 'F276',
          ownerUserId: owner,
          requesterCatId: catId,
          createdAt: input.createdAt,
          originRef: input.originRef,
          approvalCardRef: { threadId, messageId: 'card' },
        },
      };
    },
    async finishApprovalWitness() {
      events.push('fanout');
    },
  };
  const deps = {
    source,
    db,
    read,
    ingress,
    opportunity: f.native,
    async changePublication(input: PeoplePublicationMutation) {
      events.push(input.kind);
      if (input.kind === 'stage') {
        candidate = input.candidateRaw;
        return 'STAGED' as const;
      }
      if (input.kind === 'abort') {
        candidate = null;
        return 'ABORTED' as const;
      }
      if (input.kind !== 'anchor') assert.fail();
      candidate = input.anchoredCandidateRaw;
      return 'ANCHORED' as const;
    },
  };
  const input = {
    person: { displayName: 'Atlas', privateAliases: ['Atlas'] },
    claims: [
      {
        normalizedDraft: 'Atlas works on reliability.',
        sourceRole: 'owner_explicit',
        evidenceExcerpt: 'Atlas works on reliability.',
        payload: { kind: 'reported_fact', predicate: 'team', value: 'Reliability', assertedBy: 'owner' },
      },
    ],
    clientRequestId: 'proof-proposal',
    writeOpportunityRef: ref,
  };
  const dispatch = () => dispatchPeopleProposal(deps, input).then(peopleProposeResultSchema.parse);
  f.setTerminal({ status: 'generation_conflict' });
  assert.deepEqual(await dispatch(), { error: 'write_opportunity_generation_conflict' });
  assert.deepEqual(events, ['bind:propose', 'stage', 'settle:propose', 'abort']);
  assert.equal(candidate, null);
  events.length = 0;
  f.setTerminal({ status: 'recorded' });
  const created = await dispatch();
  assert.ok('messageId' in created && created.messageId === 'card');
  assert.deepEqual(events, ['bind:propose', 'stage', 'settle:propose', 'witness', 'anchor', 'fanout']);
});

test('F296 defer and rearm revalidate exact source after effect and recover native disposition conflicts', async () => {
  const events: string[] = [];
  const f = witness(events);
  let sourceDrift = false;
  let driftAfterStage = false;
  let stagedReceipt: ReturnType<typeof deferredPersonMemoryReceiptSchema.parse> | undefined;
  const read = {
    async get() {
      return null;
    },
    async members() {
      return [];
    },
    async readProposalMessage({ messageId }: { messageId: string }) {
      return sourceDrift
        ? { status: 'unavailable' as const, reason: 'message_not_visible' as const }
        : {
            status: 'ready' as const,
            threadId,
            messageId,
            title: null,
            occurredAt: 1,
            content: 'Owner recognizes Atlas.',
            quoteComments: [],
          };
    },
  };
  const store: MemoryPeopleDeferredCapturePort = {
    async stageDeferredCapture(input) {
      assert.equal(input.proofRef, proofRef);
      assert.equal(input.receipt.writeOpportunityReceipt?.eligibleAt, 301);
      assert.equal(input.receipt.writeOpportunityReceipt?.receiptId, input.receipt.receiptId);
      events.push('stage');
      stagedReceipt = input.receipt;
      sourceDrift = driftAfterStage;
      return { outcome: 'created', receipt: input.receipt };
    },
    async bindDeferredCaptureReentry() {
      events.push('bind_claim');
      return true;
    },
    async rearmDeferredCapture(input) {
      if (!stagedReceipt) assert.fail();
      assert.equal(input.proofRef, proofRef);
      assert.equal(input.writeOpportunityLineage.generation, 2);
      events.push('rearm');
      return {
        outcome: 'rearmed',
        receipt: {
          ...stagedReceipt,
          writeOpportunityLineage: input.writeOpportunityLineage,
          writeOpportunityReceipt: input.writeOpportunityReceipt,
        },
      };
    },
    async abortDeferredCapture(input) {
      assert.equal(input.proofRef, proofRef);
      events.push('abort');
    },
  };
  const registry = {
    resolveExactAlias: () => [
      {
        type: 'person' as const,
        entityId: 'Atlas',
        canonicalName: 'Atlas',
        matchedAlias: 'Atlas',
        provenance: [],
        sourceRevision: 'one',
      },
    ],
  };
  const input = { subject: 'Atlas', clientRequestId: 'defer', sources: [{ kind: 'message', messageId: trigger }] };
  const dispatch = (options: unknown) =>
    dispatchPeopleDefer(registry, source, read, store, options, 250, f.native).then(peopleDeferResultSchema.parse);
  assert.deepEqual(await dispatch({ ...input, writeOpportunityRef: { ...ref, generation: 2 } }), {
    error: 'write_opportunity_reentry_receipt_required',
  });
  events.length = 0;
  driftAfterStage = true;
  assert.deepEqual(await dispatch({ ...input, writeOpportunityRef: ref }), { error: 'source_drift' });
  assert.deepEqual(events, ['bind:defer', 'stage', 'invalidate', 'abort']);
  events.length = 0;
  sourceDrift = false;
  if (!stagedReceipt) assert.fail();
  f.setTerminal({ status: 'generation_conflict' });
  assert.deepEqual(
    await dispatch({
      ...input,
      writeOpportunityRef: { ...ref, generation: 2 },
      reentryReceipt: { receiptId: stagedReceipt.receiptId, claimId: 'daily-clerk-claim' },
    }),
    { error: 'write_opportunity_generation_conflict' },
  );
  assert.deepEqual(events, ['bind_claim', 'bind:defer', 'rearm', 'settle:defer', 'abort']);
});

test('F296 reports missing terminal or deferred durable authority before staging', async () => {
  const scope = { userId: owner, catId, threadId, invocationId };
  const terminal = 'write_opportunity_terminal_ledger_unavailable';
  const durable = 'write_opportunity_durable_authority_unavailable';
  const f = witness([]);
  for (const [kind, reason] of [
    ['propose', terminal],
    ['abstain', terminal],
    ['defer', durable],
  ] as const) {
    const native: MemoryPeopleOpportunityPort = {
      ...f.native,
      async bindOpportunity() {
        return { status: 'rejected', reason };
      },
    };
    assert.deepEqual(await admitPeopleOpportunity(native, source, scope, { kind, ref }), {
      error: 'write_opportunity_disposition_unavailable',
      reason,
    });
  }
});

test('F276 disposes only a live exact clerk claim after its admitted generation is recorded', async () => {
  const events: string[] = [];
  const f = witness(events);
  const native = f.native;
  const disposed = { receiptId: 'deferred_person_' + 'a'.repeat(32), claimId: 'daily-claim', disposition: 'insufficient_evidence' };
  const lineage = { ...ref, reflexId: shape.reflexId, reflexVersion: shape.reflexVersion };
  let known: typeof lineage | undefined = lineage;
  let owned = true;
  native.bindDeferredDispose = async (command) => {
    assert.deepEqual(command, disposed);
    events.push('claim');
    return owned ? { status: 'bound', ...(known ? { lineage: known } : {}) } : { status: 'conflict' };
  };
  native.applyDeferredDispose = async ({ proofRef: proved, ...command }) => {
    assert.deepEqual(command, disposed);
    assert.equal(proved, known ? proofRef : undefined);
    events.push('dispose');
    return { status: 'not_actionable' };
  };
  const nextRef = { ...ref, generation: 2, opportunityId: `write_opp_${'b'.repeat(24)}00000002` };
  const call = (writeOpportunityRef?: typeof nextRef) =>
    dispatchPeopleDeferredDispose(source, native, { action: 'dispose', ...disposed, writeOpportunityRef })
      .then(peopleDeferredActionResultSchema.parse);
  assert.deepEqual(await call(), { error: 'write_opportunity_ref_mismatch' });
  assert.deepEqual(await call(ref), { error: 'write_opportunity_ref_mismatch' });
  assert.deepEqual(await call(nextRef), { receiptId: disposed.receiptId, status: 'not_actionable' });
  assert.deepEqual(events, ['claim', 'claim', 'bind:abstain', 'claim', 'bind:abstain', 'settle:abstain', 'dispose']);

  events.length = 0;
  f.setTerminal({ status: 'generation_conflict' });
  assert.deepEqual(await call(nextRef), { error: 'write_opportunity_generation_conflict' });
  assert.deepEqual(events, ['claim', 'bind:abstain', 'settle:abstain']);

  events.length = 0;
  known = undefined;
  assert.deepEqual(await call(nextRef), { error: 'write_opportunity_ref_mismatch' });
  assert.deepEqual(await call(), { receiptId: disposed.receiptId, status: 'not_actionable' });
  owned = false;
  assert.deepEqual(await call(), { error: 'deferred_receipt_conflict' });
  assert.deepEqual(events, ['claim', 'claim', 'dispose', 'claim']);
});
