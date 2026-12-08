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
} from '@clowder-ai/plugin-memory-contract/people';
import { z } from 'zod';
import type { createEntityNudgeHooks } from '../entity-nudge/entity-nudge-hooks.js';
import type { MemoryHostPorts } from '../host-port.js';

const id = z.string().min(1);
const scope = z.object({ ownerUserId: id, catId: id, threadId: id, invocationId: id });
const initialPrepareSchema = scope.extend({
  sessionEpoch: z.number().int().nonnegative(),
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

type BaseHooks = ReturnType<typeof createEntityNudgeHooks>;
type HookCaller = Parameters<BaseHooks['init']>[1];
type Scope = z.infer<typeof scope>;
type SlotWindow = { readonly validFrom: number; readonly expiresAt: number };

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
  native: MemoryAsrPersonMemoryPresentationPort,
  base: BaseHooks,
) {
  const pending = new Map<string, Map<string, ReadonlyMap<string, SlotWindow>>>();

  async function authorized(input: Scope, caller: HookCaller) {
    if (!sameCaller(input, caller) || caller?.signal?.aborted) return false;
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
    await source.assertCurrent();
    caller?.signal?.throwIfAborted();
    const { attemptRef } = input;
    const invocation = scopeKey(input);
    const pendingAttempt = attemptKey(input);
    const previous = pending.get(invocation);
    previous?.delete(pendingAttempt);
    if (!previous?.size) pending.delete(invocation);

    const prepared = asrPersonMemoryPresentationPreparationSchema.safeParse(
      await native.readPreparation({ attemptRef }).catch(() => null),
    );
    await source.assertCurrent();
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
        return isTurnProviderSettlePayload(value) ? settle(value, caller) : { settledRefs: [] };
      }
      if (phase === 'prepare_presentation') {
        const presentationPlan = isTurnProviderPreparePayload(value) ? await prepare(value, caller) : undefined;
        return { fragments: [], ...(presentationPlan ? { presentationPlan } : {}) };
      }
      const ordinary = base.init(value, caller);
      const parsed = initialPrepareSchema.safeParse(value);
      if (!parsed.success) return ordinary;
      const { presentation, ...payload } = parsed.data;
      const [result, presentationPlan] = await Promise.all([
        ordinary,
        prepare({ ...payload, ...presentation }, caller),
      ]);
      return presentationPlan ? { ...result, presentationPlan } : result;
    },
    async ended(value: unknown, caller?: HookCaller): Promise<void> {
      const ended = scope.safeParse(value);
      if (ended.success && sameCaller(ended.data, caller)) pending.delete(scopeKey(ended.data));
      await base.ended(value, caller);
    },
    close() {
      pending.clear();
      base.close();
    },
  };
}
