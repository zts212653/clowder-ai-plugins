import { randomUUID } from 'node:crypto';
import type {
  SerializablePresentationEnvelope,
  TurnInitResult,
  TurnPresentationPlan,
  TurnProviderPreparePayload,
  TurnProviderSettlePayload,
  TurnProviderSettleResult,
} from '@clowder-ai/plugin-contract';
import { isTurnProviderPreparePayload, isTurnProviderSettlePayload } from '@clowder-ai/plugin-contract/lifecycle-hooks';
import {
  asrPersonMemoryDynamicSceneEntryV1Schema,
  asrPersonMemoryPresentationCommitResultSchema,
  asrPersonMemoryPresentationPreparationSchema,
  asrPersonMemoryPresentationSettlementSchema,
  type AsrPersonMemoryDynamicSceneEntryV1,
  type MemoryAsrPersonMemoryPresentationPort,
  type BoundAsrPersonMemorySceneWithRef,
} from '@clowder-ai/plugin-memory-contract/people';
import { z } from 'zod';
import type { createTasteTurnPresentation } from '../cue/taste-turn-presentation.js';
import type { createEntityNudgeHooks } from '../entity-nudge/entity-nudge-hooks.js';
import type { MemoryHostPorts } from '../host-port.js';
import type { createThreadOverviewOpening } from '../operations/thread-overview-opening.js';
import type { createProactiveMemoryNudges } from '../proactive-memory/turn-nudges.js';
import type { createProfileRelationshipOpening } from '../profile/profile-relationship-opening.js';
import { projectOpportunitySourceRefs } from './private-asr-reentry.js';
import type { createPrivateWriteOpportunities } from './private-write-opportunities.js';

const id = z.string().min(1);
const scope = z.object({ ownerUserId: id, catId: id, threadId: id, invocationId: id });
const initialPrepareSchema = scope.extend({
  sessionEpoch: z.number().int().nonnegative(),
  triggerMessage: z.object({ id, text: z.string(), origin: z.enum(['human', 'cat', 'connector', 'system']) }).optional(),
  presentation: z.object({ phase: z.literal('prepare_presentation'), attemptRef: id }).strict(),
  presentationBudget: z
    .object({
      maxChars: z.number().int().nonnegative(),
      maxFragments: z.number().int().nonnegative(),
    })
    .strict(),
});
const ownerCell = 'memory/private-person-relationship';
const invalidators = ['source_corrected', 'source_forgotten', 'scope_revoked', 'superseded', 'expired'].map((ref) => ({
  owner: ownerCell,
  ref,
}));

type EntityHooks = ReturnType<typeof createEntityNudgeHooks>;
type BaseHooks = Pick<EntityHooks, 'init' | 'ended' | 'close'> &
  Partial<Pick<EntityHooks, 'offeredRef' | 'settle'>>;
type HookCaller = Parameters<BaseHooks['init']>[1];
type Scope = z.infer<typeof scope>;
type SlotWindow = { readonly validFrom: number; readonly expiresAt: number };
type PrivateOpportunityStore = Pick<ReturnType<typeof createPrivateWriteOpportunities>, 'readLineageStates' | 'recordPresentation'>;
type Candidate = {
  scene: AsrPersonMemoryDynamicSceneEntryV1;
  source: { kind: 'message'; threadId: string; messageId: string };
};
type PrivatePresentation = {
  opportunities: PrivateOpportunityStore;
  read(input: Scope & { originTriggerMessageId: string }): Promise<readonly Candidate[]>;
};

function scopeKey({ ownerUserId, threadId, catId, invocationId }: Scope) {
  return JSON.stringify([ownerUserId, threadId, catId, invocationId]);
}

function attemptKey({ sessionEpoch, attemptRef }: TurnProviderPreparePayload | TurnProviderSettlePayload) {
  return JSON.stringify([sessionEpoch, attemptRef]);
}

function sameCaller(input: Scope, caller: HookCaller) {
  return (
    caller &&
    caller.userId === input.ownerUserId &&
    caller.threadId === input.threadId &&
    caller.catId === input.catId &&
    caller.invocationId === input.invocationId
  );
}

function matchesLiveOffer(offered: Candidate, current: Candidate): boolean {
  const expected = offered.scene.opportunity;
  const live = current.scene.opportunity;
  return (
    current.source.threadId === offered.source.threadId &&
    current.source.messageId === offered.source.messageId &&
    live.opportunityId === expected.opportunityId &&
    live.dedupeLineage === expected.dedupeLineage &&
    live.generation === expected.generation &&
    live.scope.ownerUserId === expected.scope.ownerUserId &&
    live.scope.threadId === expected.scope.threadId &&
    live.consumer.catId === expected.consumer.catId &&
    live.eligibleAt === expected.eligibleAt &&
    live.expiresAt === expected.expiresAt &&
    live.sourceCoordinates.length === expected.sourceCoordinates.length &&
    live.sourceCoordinates.every((coordinate, index) => {
      const previous = expected.sourceCoordinates[index];
      return (
        coordinate.artifactId === previous.artifactId &&
        coordinate.sourceHandle === previous.sourceHandle &&
        coordinate.sourceRevision === previous.sourceRevision &&
        coordinate.segment.start === previous.segment.start &&
        coordinate.segment.end === previous.segment.end &&
        coordinate.speaker.externalSpeakerId === previous.speaker.externalSpeakerId &&
        coordinate.speaker.attributionRevision === previous.speaker.attributionRevision &&
        coordinate.speaker.attributionCeiling === previous.speaker.attributionCeiling
      );
    })
  );
}

function renderEnvelope(
  opportunity: AsrPersonMemoryDynamicSceneEntryV1['opportunity'],
  sourceMessageId: string,
): SerializablePresentationEnvelope {
  const { opportunityId, dedupeLineage, generation, sourceCoordinates } = opportunity;
  const source = sourceMessageId
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
  const segment = [
    '<person-memory-write-opportunity v="1">',
    'mechanical_observation:' +
      sourceCoordinates.length +
      ' mappings; not intent/importance/truth; source_message=' +
      source,
    'writeOpportunityRef: opportunityId=' +
      opportunityId +
      ' dedupeLineage=' +
      dedupeLineage +
      ' generation=' +
      generation,
    'load proactive-memory-judgment; propose | defer | abstain via cat_cafe_remember target person | person_defer | person_abstain; pass the writeOpportunityRef triple above verbatim in that payload.',
    '</person-memory-write-opportunity>',
  ].join('\n');
  const subjectKey = 'write-opportunity:' + dedupeLineage;
  const asOf = { kind: 'version', value: String(generation) } as const;
  return {
    candidate: {
      subjectKey,
      asOf,
      sourceTier: 'T0',
      requested: 'state',
      epistemicCeiling: 'mechanical_observation',
    },
    segments: { state: segment },
    admission: {
      opportunityId,
      opportunityKind: 'write',
      producerOwner: ownerCell,
      consumerScope: { kind: 'cat', ...opportunity.scope, consumerCatId: opportunity.consumer.catId },
      entryVersion: opportunity.reflexId + ':' + opportunity.reflexVersion,
      subjectKey,
      asOf,
      sourceRefs: sourceCoordinates.map((coordinate) =>
        [
          coordinate.artifactId,
          coordinate.sourceHandle,
          coordinate.sourceRevision,
          coordinate.segment.start + '-' + coordinate.segment.end,
          coordinate.speaker.externalSpeakerId,
          coordinate.speaker.attributionRevision,
        ].join('@'),
      ),
      eligibleSurfaces: ['dynamic_context'],
      presentationPolicyRef: 'F296.OpportunityPresentation',
      tokenBudget: 160,
      dedupeKey: dedupeLineage + ':' + generation,
      expiresAt: opportunity.expiresAt,
      invalidators,
      epistemicCeiling: opportunity.epistemicCeiling,
    },
  };
}

export function createAsrPersonMemoryPresentation(
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  native: MemoryAsrPersonMemoryPresentationPort | undefined,
  base: BaseHooks,
  owned?: PrivatePresentation,
  taste?: ReturnType<typeof createTasteTurnPresentation>,
  profile?: Pick<ReturnType<typeof createProfileRelationshipOpening>, 'offeredRef' | 'settle'>,
  overview?: Pick<ReturnType<typeof createThreadOverviewOpening>, 'offeredRefs' | 'settle'>,
  proactive?: Pick<Awaited<ReturnType<typeof createProactiveMemoryNudges>>, 'offeredRef' | 'settle'>,
) {
  const asrEnabled = Boolean(native || owned);
  const pending = new Map<string, Map<string, ReadonlyMap<string, SlotWindow>>>();
  const privateSlots = new Map<string, { originTriggerMessageId: string; candidates: Map<string, Candidate>; expiresAt: number }>();

  async function authorized(input: Scope, caller: HookCaller) {
    if (!sameCaller(input, caller) || caller?.signal?.aborted) return false;
    if (owned) return true;
    const live = await source.caller();
    return (
      live.userId === input.ownerUserId &&
      live.threadId === input.threadId &&
      live.invocationId === input.invocationId &&
      live.viewer.type === 'cat' &&
      live.viewer.catId === input.catId
    );
  }

  async function prepare(
    input: TurnProviderPreparePayload,
    caller: HookCaller,
  ): Promise<TurnPresentationPlan | undefined> {
    if (!(await authorized(input, caller))) return undefined;
    const assertCurrent = owned ? caller?.assertCurrent : () => source.assertCurrent();
    if (!assertCurrent) return undefined;
    await assertCurrent();
    caller?.signal?.throwIfAborted();
    const { attemptRef } = input;
    const invocation = scopeKey(input);
    const pendingAttempt = attemptKey(input);
    const previous = pending.get(invocation);
    previous?.delete(pendingAttempt);
    if (!previous?.size) pending.delete(invocation);

    const originTriggerMessageId = caller?.originTriggerMessageId;
    const now = Date.now();
    const candidatesByRef = new Map<string, Candidate>();
    if (owned && originTriggerMessageId) {
      const candidates = await owned.read({ ...input, originTriggerMessageId });
      for (const candidate of candidates.slice(0, 8)) candidatesByRef.set(randomUUID(), candidate);
    }
    const ownFacts = owned && (() => {
      const candidates = [...candidatesByRef].map(([slotRef, candidate]): BoundAsrPersonMemorySceneWithRef => ({
        slotRef, scene: candidate.scene,
        source: { kind: 'message', threadId: candidate.source.threadId, presentationThreadId: input.threadId,
          sourceMessageId: candidate.source.messageId, authorUserId: input.ownerUserId,
          authorRole: 'owner', visibility: 'verified_live_owner_message' },
      }));
      const lineages = [...candidatesByRef.values()].map(({ scene }) => scene.opportunity.dedupeLineage);
      const terminalLineages = [...owned.opportunities.readLineageStates(input.ownerUserId, lineages)].map(
        ([dedupeLineage, state]) => ({ dedupeLineage, invalidatedReason: state.invalidatedReason,
          terminalGenerations: [...state.terminalGenerations.keys()] }),
      );
      return { status: 'ready', now, candidates, terminalLineages, presentationSupported: true };
    })();
    const prepared = asrPersonMemoryPresentationPreparationSchema.safeParse(
      ownFacts ?? await native?.readPreparation({ attemptRef }).catch(() => null),
    );
    await assertCurrent();
    caller?.signal?.throwIfAborted();
    if (!prepared.success) return undefined;
    const facts = prepared.data;
    const offers: Array<TurnPresentationPlan['offers'][number]> = [];
    const omitted: Array<TurnPresentationPlan['omitted'][number]> = [];
    if (facts.status !== 'terminal_read_failed') {
      const { now, candidates, terminalLineages } = facts;
      const terminals = new Map(terminalLineages.map((terminal) => [terminal.dedupeLineage, terminal]));
      const seen = new Set<string>();
      const slots = new Set<string>();
      for (const { scene, source: witness, slotRef } of candidates) {
        if (
          witness.authorUserId !== input.ownerUserId ||
          (witness.presentationThreadId ?? witness.threadId) !== input.threadId
        )
          continue;

        const parsed = asrPersonMemoryDynamicSceneEntryV1Schema.safeParse(scene);
        if (!parsed.success) continue;
        const { opportunity } = parsed.data;
        const { dedupeLineage, generation, eligibleAt: validFrom, expiresAt } = opportunity;
        if (
          opportunity.scope.ownerUserId !== input.ownerUserId ||
          opportunity.scope.threadId !== input.threadId ||
          opportunity.consumer.catId !== input.catId ||
          now < validFrom ||
          now >= expiresAt
        )
          continue;

        const terminal = terminals.get(dedupeLineage);
        const generationKey = dedupeLineage + ':' + generation;
        if (
          seen.has(generationKey) ||
          slots.has(slotRef) ||
          terminal?.invalidatedReason ||
          terminal?.terminalGenerations.includes(generation)
        )
          continue;
        seen.add(generationKey);
        slots.add(slotRef);
        const slot = { opaqueRef: slotRef, validFrom, expiresAt };
        if (facts.status === 'unavailable' || !facts.presentationSupported) {
          omitted.push(slot);
        } else {
          offers.push({ ...slot, envelope: renderEnvelope(opportunity, witness.sourceMessageId) });
        }
      }
    }
    if (offers.length) {
      const attempts = pending.get(invocation) ?? new Map<string, ReadonlyMap<string, SlotWindow>>();
      attempts.set(
        pendingAttempt,
        new Map(offers.map(({ opaqueRef, validFrom, expiresAt }) => [opaqueRef, { validFrom, expiresAt }])),
      );
      pending.set(invocation, attempts);
    }
    if (owned && originTriggerMessageId && offers.length) {
      for (const [key, attempt] of privateSlots) if (attempt.expiresAt <= now) privateSlots.delete(key);
      privateSlots.set(invocation + pendingAttempt, {
        originTriggerMessageId,
        candidates: new Map(offers.flatMap(({ opaqueRef }) => {
          const candidate = candidatesByRef.get(opaqueRef);
          return candidate ? [[opaqueRef, candidate]] : [];
        })),
        expiresAt: Math.max(...offers.map(({ expiresAt }) => expiresAt)),
      });
    }
    return { attemptRef, offers, omitted };
  }

  async function settle(input: TurnProviderSettlePayload, caller: HookCaller): Promise<TurnProviderSettleResult> {
    const empty = { settledRefs: [] };
    if (!(await authorized(input, caller))) return empty;
    const invocation = scopeKey(input);
    const attempts = pending.get(invocation);
    const pendingAttempt = attemptKey(input);
    const slots = attempts?.get(pendingAttempt);
    const { attemptRef, deliveredRefs } = input;
    if (!slots || !deliveredRefs.length || deliveredRefs.some((ref) => !slots.has(ref))) return empty;

    if (owned) {
      const key = invocation + pendingAttempt;
      const attempt = privateSlots.get(key);
      const { delivery } = input;
      if (!attempt || !delivery || !caller) return empty;
      privateSlots.delete(key);
      attempts?.delete(pendingAttempt);
      if (!attempts?.size) pending.delete(invocation);
      await caller.assertCurrent();
      const current = await owned.read({ ...input, originTriggerMessageId: attempt.originTriggerMessageId });
      const records = deliveredRefs.flatMap((ref) => {
        const candidate = attempt.candidates.get(ref);
        if (!candidate || !current.some((item) => matchesLiveOffer(candidate, item))) return [];
        const { reflexId, reflexVersion, opportunityId, dedupeLineage, generation, eligibleAt, expiresAt,
          destination, rearmPredicate } = candidate.scene.opportunity;
        const { generationId, occurredAt: presentedAt } = delivery;
        if (presentedAt < eligibleAt || presentedAt >= expiresAt) return [];
        return [{ ref, delivery: {
          v: 1 as const, reflexId, reflexVersion, opportunityId, dedupeLineage, generation, eligibleAt, expiresAt,
          ownerUserId: input.ownerUserId, threadId: input.threadId, consumerCatId: input.catId,
          invocationId: input.invocationId, generationId, presentedAt, rearmPredicate,
          destinationProposalContract: destination.proposalContract, sourceRefs: projectOpportunitySourceRefs(candidate.scene.opportunity),
          evidenceRef: 'context-delivery:' + input.invocationId + ':' + generationId,
          continuityDispositionRef: 'turn-presentation:' + attemptRef,
        } }];
      });
      const settledRefs = await owned.opportunities.recordPresentation(records, async () => {
        caller.signal?.throwIfAborted();
        await caller.assertCurrent();
      });
      return { settledRefs };
    }
    if (!native) return empty;
    await source.assertCurrent();
    caller?.signal?.throwIfAborted();
    const observed = asrPersonMemoryPresentationSettlementSchema.safeParse(await native.readSettlement({ attemptRef }));
    if (!observed.success || !observed.data) return empty;
    const { deliveredRefs: confirmed, occurredAt, generationId } = observed.data;
    const confirmedRefs = new Set(confirmed);
    if (confirmedRefs.size !== deliveredRefs.length || deliveredRefs.some((ref) => !confirmedRefs.has(ref)))
      return empty;
    const liveRefs = deliveredRefs.filter((ref) => {
      const { validFrom, expiresAt } = slots.get(ref)!;
      return validFrom <= occurredAt && occurredAt < expiresAt;
    });
    if (!liveRefs.length) return empty;

    await source.assertCurrent();
    caller?.signal?.throwIfAborted();
    const committed = asrPersonMemoryPresentationCommitResultSchema.parse(
      await native.commitDelivered({ attemptRef, generationId, slotRefs: liveRefs }),
    );
    if (committed.settledRefs.some((ref) => !liveRefs.includes(ref))) return empty;
    attempts?.delete(pendingAttempt);
    if (!attempts?.size) pending.delete(invocation);
    return committed;
  }

  return {
    async init(value: unknown, caller?: HookCaller): Promise<TurnInitResult | TurnProviderSettleResult> {
      const phase = (value as { phase?: unknown } | null)?.phase;
      if (phase === 'settle_presentation') {
        if (!isTurnProviderSettlePayload(value)) return { settledRefs: [] };
        const tasteRef = taste?.offeredRef(value, caller);
        const entityRef = base.offeredRef?.(value, caller);
        const profileRef = profile?.offeredRef(value, caller);
        const overviewRefs = overview?.offeredRefs(value, caller) ?? [];
        const proactiveRef = proactive?.offeredRef(value, caller);
        const deliveredOverview = value.deliveredRefs.filter((ref) => overviewRefs.includes(ref));
        const asrRefs = value.deliveredRefs.filter((ref) =>
          ref !== tasteRef && ref !== entityRef && ref !== profileRef && ref !== proactiveRef && !overviewRefs.includes(ref));
        const asrSlots = pending.get(scopeKey(value))?.get(attemptKey(value));
        if (asrRefs.some((ref) => !asrSlots?.has(ref))) return { settledRefs: [] };
        const results = await Promise.all([
          asrEnabled && asrRefs.length ? settle({ ...value, deliveredRefs: asrRefs }, caller) : undefined,
          tasteRef && value.deliveredRefs.includes(tasteRef)
            ? taste?.settle({ ...value, deliveredRefs: [tasteRef] }, caller) : undefined,
          entityRef && value.deliveredRefs.includes(entityRef)
            ? base.settle?.({ ...value, deliveredRefs: [entityRef] }, caller) : undefined,
          caller && profileRef && value.deliveredRefs.includes(profileRef)
            ? profile?.settle({ ...value, deliveredRefs: [profileRef] }, caller) : undefined,
          caller && deliveredOverview.length
            ? overview?.settle({ ...value, deliveredRefs: deliveredOverview }, caller) : undefined,
          caller && proactiveRef && value.deliveredRefs.includes(proactiveRef)
            ? proactive?.settle({ ...value, deliveredRefs: [proactiveRef] }, caller) : undefined,
        ]);
        return { settledRefs: results.flatMap((result) => result?.settledRefs ?? []) };
      }
      if (phase === 'prepare_presentation') {
        const presentationPlan = asrEnabled && isTurnProviderPreparePayload(value) ? await prepare(value, caller) : undefined;
        return { fragments: [], ...(presentationPlan ? { presentationPlan } : {}) };
      }
      const ordinary = base.init(value, caller);
      const parsed = initialPrepareSchema.safeParse(value);
      if (!parsed.success) return ordinary;
      const { presentation, triggerMessage, ...payload } = parsed.data;
      const [result, asrPlan, tastePlan] = await Promise.all([
        ordinary,
        asrEnabled ? prepare({ ...payload, ...presentation }, caller) : undefined,
        triggerMessage ? taste?.prepare({ ...payload, presentation, triggerMessage }, caller) : undefined,
      ]);
      const plans = [result.presentationPlan, asrPlan, tastePlan].filter((plan) => plan !== undefined);
      if (plans.length === 0) return result;
      return { ...result, presentationPlan: {
        attemptRef: presentation.attemptRef,
        offers: plans.flatMap((plan) => plan.offers),
        omitted: plans.flatMap((plan) => plan.omitted),
      } };
    },
    async ended(value: unknown, caller?: HookCaller): Promise<void> {
      const ended = scope.safeParse(value);
      if (ended.success && sameCaller(ended.data, caller)) {
        taste?.ended(ended.data, caller);
        const key = scopeKey(ended.data);
        for (const attempt of pending.get(key)?.keys() ?? []) privateSlots.delete(key + attempt);
        pending.delete(key);
      }
      await base.ended(value, caller);
    },
    close() {
      pending.clear();
      privateSlots.clear();
      taste?.close();
      base.close();
    },
  };
}
