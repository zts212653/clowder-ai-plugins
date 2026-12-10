import assert from 'node:assert/strict';
import test from 'node:test';
import { isTurnInitResult, type TurnInitResult, type TurnProviderSettlePayload } from '@clowder-ai/plugin-contract';
import type {
  AsrPersonMemoryDynamicSceneEntryV1,
  BoundAsrPersonMemorySceneWithRef,
  MemoryAsrPersonMemoryPresentationPort,
} from '@clowder-ai/plugin-memory-contract/people';
import { createAsrPersonMemoryPresentation } from '../src/people/asr-person-memory-presentation.js';

const scope = {
  ownerUserId: 'owner',
  threadId: 'clerk-thread',
  catId: 'clerk',
  invocationId: 'turn-1',
  sessionEpoch: 2,
};
const caller = {
  userId: scope.ownerUserId,
  threadId: scope.threadId,
  catId: scope.catId,
  invocationId: scope.invocationId,
  async assertCurrent() {},
};
const admittedGenerationId = 'sha256:' + 'a'.repeat(64);
const currentOrdinary: TurnInitResult = {
  fragments: [{ id: 'entity-reading', tier: 'hint', text: 'entity hint' }],
  receipts: [{ hookId: 'entity-reading', opaqueRef: 'entity-receipt' }],
};
const sourceRevision = 'sha256:' + 'b'.repeat(64);
const attributionRevision = 'sha256:' + 'c'.repeat(64);

function scene(
  ordinal: number,
  generation: number,
  overrides: Partial<AsrPersonMemoryDynamicSceneEntryV1['opportunity']> = {},
): AsrPersonMemoryDynamicSceneEntryV1 {
  const hash = ordinal.toString(16).padEnd(32, '0');
  return {
    v: 1,
    kind: 'memory_write_opportunity',
    surface: 'dynamic_context',
    opportunity: {
      v: 1,
      opportunityId: 'write_opp_' + hash.slice(0, 24) + generation.toString(16).padStart(8, '0'),
      dedupeLineage: 'write_lineage_' + hash,
      generation,
      producer: 'meeting_artifact',
      reflexId: 'asr-person-memory',
      reflexVersion: 1,
      consumer: { kind: 'cat', catId: scope.catId },
      scope: { ownerUserId: scope.ownerUserId, threadId: scope.threadId },
      observedAt: 0,
      eligibleAt: 10,
      expiresAt: 100,
      epistemicCeiling: 'mechanical_observation',
      destination: { lane: 'person_memory', proposalContract: 'F276.CaptureCandidate.v1' },
      rearmPredicate: 'next_eligible_owner_context_after_defer',
      sourceCoordinates: [
        {
          kind: 'asr_transcript_segment',
          artifactId: 'meeting-1',
          sourceHandle: 'segment-ref',
          sourceRevision,
          segment: { unit: 'utf8_byte', start: 1, end: 8 },
          speaker: {
            externalSpeakerId: 'speaker-1',
            label: 'Internal speaker name',
            attributionRevision,
            attributionCeiling: 'owner_confirmed_mapping',
          },
        },
      ],
      ...overrides,
    },
  };
}

function witness(
  slotRef: string,
  value: unknown,
  overrides: Partial<BoundAsrPersonMemorySceneWithRef['source']> = {},
): BoundAsrPersonMemorySceneWithRef {
  return {
    slotRef,
    scene: value,
    source: {
      kind: 'message',
      threadId: 'origin-thread',
      presentationThreadId: scope.threadId,
      sourceMessageId: '<owner&source>',
      authorUserId: scope.ownerUserId,
      authorRole: 'owner',
      visibility: 'verified_live_owner_message',
      ...overrides,
    },
  };
}

type Prep = Awaited<ReturnType<MemoryAsrPersonMemoryPresentationPort['readPreparation']>>;
type Settlement = Awaited<ReturnType<MemoryAsrPersonMemoryPresentationPort['readSettlement']>>;
type Commit = Parameters<MemoryAsrPersonMemoryPresentationPort['commitDelivered']>[0];
type Ready = Extract<Prep, { status: 'ready' }>;

function fixture(facts: Ready) {
  const control = { facts: facts as Prep, proof: null as Settlement, throws: false };
  const preparationCalls: string[] = [];
  const settlementCalls: string[] = [];
  const commitAttempts: Commit[] = [];
  const durableWrites: string[] = [];
  let ordinaryCalls = 0;
  const native: MemoryAsrPersonMemoryPresentationPort = {
    async readPreparation({ attemptRef }) {
      preparationCalls.push(attemptRef);
      if (control.throws) throw new Error('ASR authority unavailable');
      return control.facts;
    },
    async readSettlement({ attemptRef }) {
      settlementCalls.push(attemptRef);
      return control.proof;
    },
    async commitDelivered(commit) {
      commitAttempts.push(commit);
      if (commit.generationId !== admittedGenerationId) return { settledRefs: [] };
      durableWrites.push(...commit.slotRefs);
      return { settledRefs: commit.slotRefs };
    },
  };
  const hooks = createAsrPersonMemoryPresentation(
    {
      async caller() {
        return {
          userId: scope.ownerUserId,
          threadId: scope.threadId,
          invocationId: scope.invocationId,
          viewer: { type: 'cat', catId: scope.catId },
        };
      },
      async assertCurrent() {},
    },
    native,
    {
      async init() {
        ordinaryCalls++;
        return currentOrdinary;
      },
      async ended() {},
      close() {},
    },
  );
  const prepare = (attemptRef: string) => ({
    ...scope,
    phase: 'prepare_presentation',
    attemptRef,
    presentationBudget: { maxChars: 300, maxFragments: 2 },
  });
  const runPrepare = async (attemptRef: string) => {
    const result = await hooks.init(prepare(attemptRef), caller);
    assert.ok(isTurnInitResult(result));
    assert.ok(result.presentationPlan);
    return result.presentationPlan;
  };
  const settle = (attemptRef: string, deliveredRefs = ['live']): TurnProviderSettlePayload => ({
    ...scope,
    phase: 'settle_presentation',
    attemptRef,
    deliveredRefs,
  });
  return {
    control,
    hooks,
    preparationCalls,
    settlementCalls,
    commitAttempts,
    durableWrites,
    ordinaryCalls: () => ordinaryCalls,
    prepare,
    runPrepare,
    settle,
  };
}

function ready(candidates: Ready['candidates'], terminalLineages: Ready['terminalLineages'] = []): Ready {
  return { status: 'ready', now: 50, presentationSupported: true, candidates, terminalLineages };
}
const observed = (
  deliveredRefs: string[],
  occurredAt = 52,
  generationId = admittedGenerationId,
): NonNullable<Settlement> => ({
  deliveredRefs,
  occurredAt,
  generationId,
  evidenceRef: 'context-delivery:verified-body',
  continuityDispositionRef: 'continuity:owner',
});

test('F296 preserves the ordinary hook and offers only live ASR generations with the exact old XML', async () => {
  const live = scene(1, 1);
  const closed = scene(2, 1);
  const reentry = scene(2, 2);
  const invalidated = scene(3, 1);
  const f = fixture(
    ready(
      [
        witness('live', live),
        witness('duplicate', live),
        witness('closed', closed),
        witness('reentry', reentry),
        witness('invalidated', invalidated),
        witness('expired', scene(4, 1, { expiresAt: 50 })),
        witness('future', scene(5, 1, { eligibleAt: 51 })),
        witness('foreign', scene(6, 1), { authorUserId: 'other' }),
        witness('wrong-clerk-thread', scene(7, 1), { presentationThreadId: undefined }),
        witness('malformed', { unexpected: 1 }),
      ],
      [
        { dedupeLineage: closed.opportunity.dedupeLineage, terminalGenerations: [1] },
        {
          dedupeLineage: invalidated.opportunity.dedupeLineage,
          terminalGenerations: [],
          invalidatedReason: 'scope_revoked',
        },
      ],
    ),
  );
  const nested = {
    ...scope,
    triggerMessage: { id: 'clerk-packet', text: 'safe context', origin: 'connector' },
    recentMessageRefs: [],
    presentation: { phase: 'prepare_presentation', attemptRef: 'attempt-1' },
    presentationBudget: { maxChars: 300, maxFragments: 2 },
  };
  const result = await f.hooks.init(nested, caller);
  assert.ok(isTurnInitResult(result));
  const { presentationPlan, ...base } = result;
  assert.deepEqual(base, currentOrdinary);
  assert.ok(presentationPlan);
  assert.deepEqual(
    presentationPlan.offers.map(({ opaqueRef }) => opaqueRef),
    ['live', 'reentry'],
  );
  assert.deepEqual(presentationPlan.omitted, []);
  const [first, second] = presentationPlan.offers;
  assert.equal(
    first.envelope.segments.state,
    [
      '<person-memory-write-opportunity v="1">',
      'mechanical_observation:1 mappings; not intent/importance/truth; source_message=&lt;owner&amp;source&gt;',
      'writeOpportunityRef: opportunityId=' +
        live.opportunity.opportunityId +
        ' dedupeLineage=' +
        live.opportunity.dedupeLineage +
        ' generation=1',
      'load proactive-memory-judgment; propose | defer | abstain via cat_cafe_remember target person | person_defer | person_abstain; pass the writeOpportunityRef triple above verbatim in that payload.',
      '</person-memory-write-opportunity>',
    ].join('\n'),
  );
  assert.equal(second.envelope.segments.state?.includes('generation=2'), true);
  assert.deepEqual(first.envelope.admission.sourceRefs, [
    ['meeting-1', 'segment-ref', sourceRevision, '1-8', 'speaker-1', attributionRevision].join('@'),
  ]);
  assert.equal(JSON.stringify(presentationPlan).includes('Internal speaker name'), false);
  assert.equal('receipt' in first.envelope, false);
  assert.equal(f.ordinaryCalls(), 1);
  assert.deepEqual(f.durableWrites, []);
});

test('F296 keeps unsupported or unavailable observations omitted and never gives them a delivery grant', async () => {
  const facts = ready([witness('live', scene(1, 1))]);
  const f = fixture({ ...facts, presentationSupported: false });
  const unsupported = await f.runPrepare('unsupported');
  assert.deepEqual(unsupported.offers, []);
  assert.deepEqual(unsupported.omitted, [{ opaqueRef: 'live', validFrom: 10, expiresAt: 100 }]);

  f.control.facts = { ...facts, status: 'unavailable' };
  const unavailable = await f.runPrepare('no-store');
  assert.deepEqual(unavailable.offers, []);
  assert.deepEqual(unavailable.omitted, unsupported.omitted);
  f.control.proof = observed(['live']);
  assert.deepEqual(await f.hooks.init(f.settle('no-store'), caller), { settledRefs: [] });

  f.control.facts = { status: 'terminal_read_failed' };
  assert.deepEqual(await f.runPrepare('ledger-failed'), { attemptRef: 'ledger-failed', offers: [], omitted: [] });
  assert.deepEqual(f.settlementCalls, []);
  assert.deepEqual(f.commitAttempts, []);

  f.control.throws = true;
  const { phase: _phase, attemptRef, ...initial } = f.prepare('source-failed');
  assert.deepEqual(
    await f.hooks.init({ ...initial, presentation: { phase: 'prepare_presentation', attemptRef } }, caller),
    currentOrdinary,
  );
});

test('F296 settles only the latest exact body acknowledgement and Native-confirmed generation', async () => {
  const f = fixture(
    ready([witness('live', scene(1, 1)), witness('expired-at-delivery', scene(2, 1, { expiresAt: 60 }))]),
  );
  await f.runPrepare('first');
  const request = f.settle('first');
  assert.deepEqual(await f.hooks.init({ ...request, evidenceRef: 'caller-supplied' }, caller), { settledRefs: [] });
  assert.deepEqual(await f.hooks.init({ ...request, sessionEpoch: 1 }, caller), { settledRefs: [] });
  assert.deepEqual(await f.hooks.init(f.settle('first', ['unissued']), caller), { settledRefs: [] });
  assert.deepEqual(f.settlementCalls, []);

  f.control.proof = null;
  assert.deepEqual(await f.hooks.init(request, caller), { settledRefs: [] });
  f.control.proof = observed(['different-body']);
  assert.deepEqual(await f.hooks.init(request, caller), { settledRefs: [] });
  f.control.proof = observed(['live'], 52, 'wrong-generation-format');
  assert.deepEqual(await f.hooks.init(request, caller), { settledRefs: [] });
  assert.deepEqual(f.commitAttempts, []);

  const wrongGeneration = 'sha256:' + 'd'.repeat(64);
  f.control.proof = observed(['live'], 52, wrongGeneration);
  assert.deepEqual(await f.hooks.init(request, caller), { settledRefs: [] });
  assert.deepEqual(f.commitAttempts.splice(0), [
    { attemptRef: 'first', generationId: wrongGeneration, slotRefs: ['live'] },
  ]);
  assert.deepEqual(f.durableWrites, []);

  await f.runPrepare('latest');
  const fresh = f.settle('latest', ['live', 'expired-at-delivery']);
  f.control.proof = observed(['expired-at-delivery', 'live'], 60);
  assert.deepEqual(await f.hooks.init(fresh, caller), { settledRefs: ['live'] });
  assert.deepEqual(f.commitAttempts, [
    { attemptRef: 'latest', generationId: admittedGenerationId, slotRefs: ['live'] },
  ]);
  assert.deepEqual(f.durableWrites, ['live']);
  assert.deepEqual(await f.hooks.init(fresh, caller), { settledRefs: [] });
  assert.equal(f.commitAttempts.length, 1);
});

test('mixed receipts keep Taste and ASR refs separate and reject corrected ASR sources', async () => {
  const at = Date.now();
  const original = scene(1, 1, { observedAt: at - 2, eligibleAt: at - 1, expiresAt: at + 60_000 });
  const source = { kind: 'message' as const, threadId: scope.threadId, messageId: 'owner-message' };
  let current = original;
  const writes: string[] = [];
  const tasteRef = 'taste-fixture-slot';
  const donor = fixture(ready([witness('donor', scene(1, 1))]));
  const [donatedOffer] = (await donor.runPrepare('donor-attempt')).offers;
  const taste: NonNullable<Parameters<typeof createAsrPersonMemoryPresentation>[4]> = {
    async prepare({ presentation }) {
      assert.ok(presentation);
      return { attemptRef: presentation.attemptRef, offers: [{ ...donatedOffer, opaqueRef: tasteRef }], omitted: [] };
    },
    offeredRef: () => tasteRef,
    async settle({ deliveredRefs }) {
      assert.deepEqual(deliveredRefs, [tasteRef]);
      writes.push('taste');
      return { settledRefs: [tasteRef] };
    },
    ended() {},
    close() {},
  };
  const hooks = createAsrPersonMemoryPresentation({
    async caller() {
      return { userId: scope.ownerUserId, viewer: { type: 'cat' as const, catId: scope.catId },
        threadId: scope.threadId, invocationId: scope.invocationId };
    },
    async assertCurrent() {},
  }, undefined, {
    async init() { return { fragments: [] }; },
    async ended() {},
    close() {},
  }, {
    async read() { return [{ source, scene: current }]; },
    opportunities: {
      readLineageStates: () => new Map(),
      async recordPresentation(records, assertCurrent) {
        await assertCurrent();
        writes.push(...records.map(({ ref }) => ref));
        return records.map(({ ref }) => ref);
      },
    },
  }, taste);
  const owner = { ...caller, originTriggerMessageId: source.messageId };
  const prepare = async (attemptRef: string) => {
    const initial = await hooks.init({
      ...scope, triggerMessage: { ...source, id: source.messageId, origin: 'human', text: 'ELI5' },
      presentation: { phase: 'prepare_presentation', attemptRef }, presentationBudget: { maxChars: 1000, maxFragments: 2 },
    }, owner);
    assert.ok(isTurnInitResult(initial));
    const deliver = initial.presentationPlan?.offers.map(({ opaqueRef }) => opaqueRef);
    assert.equal(deliver?.length, 2);
    assert.ok(deliver);
    return {
      ...scope, phase: 'settle_presentation' as const, attemptRef, deliveredRefs: deliver,
      delivery: { generationId: admittedGenerationId, occurredAt: Date.now() },
    };
  };

  const valid = await prepare('fresh-physical-source');
  assert.deepEqual(await hooks.init({ ...valid, deliveredRefs: [...valid.deliveredRefs, 'unknown-ref'] }, owner),
    { settledRefs: [] });
  assert.deepEqual(writes, []);
  assert.deepEqual(await hooks.init(valid, owner), { settledRefs: valid.deliveredRefs });
  assert.deepEqual(writes.splice(0).sort(), [valid.deliveredRefs[0], 'taste'].sort());

  const invalidated = await prepare('corrected-physical-source');
  current = { ...original, opportunity: { ...original.opportunity, sourceCoordinates: [
    { ...original.opportunity.sourceCoordinates[0], sourceRevision: 'sha256:' + 'f'.repeat(64) },
  ] } };
  assert.deepEqual(await hooks.init(invalidated, owner), { settledRefs: [tasteRef] });
  assert.deepEqual(writes, ['taste']);
});
