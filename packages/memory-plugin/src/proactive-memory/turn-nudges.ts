import { randomUUID } from 'node:crypto';
import type { TurnInitPayload, TurnInitResult, TurnPresentationOffer, TurnProviderSettlePayload } from '@clowder-ai/plugin-contract';
import type { PluginActionContext } from '@clowder-ai/plugin-sdk';
import type { openMemoryStorage } from '../open-memory-storage.js';
import { candidatePolicy, detectProactiveCandidates, formatProactiveContext, type OwnerWindow, type ReadOwnerWindow } from './candidate.js';
import { createProactiveNudgeReceipts, nudgeClaimLeaseMs } from './nudge-receipts.js';
import type { createProactiveRegistry } from './registry.js';

type Scope = Pick<TurnInitPayload, 'ownerUserId' | 'threadId' | 'catId' | 'invocationId'>;
type Prepared = { text: string; window: OwnerWindow; claims: string[]; expiresAt: number };
type Offer = { attemptRef: string; sessionEpoch: number; sourceId: string; prepared: Prepared; value: TurnPresentationOffer };
type Storage = Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'runWrite'>;
const empty = { fragments: [] } satisfies TurnInitResult;

function scopeKey({ ownerUserId, threadId, catId, invocationId }: Scope) {
  return JSON.stringify([ownerUserId, threadId, catId, invocationId]);
}

function matchesCaller(input: Scope, caller: PluginActionContext) {
  return caller.ownerAuthProvenance === 'strict' && !caller.signal?.aborted && caller.catId !== 'user' &&
    caller.userId === input.ownerUserId && caller.threadId === input.threadId &&
    caller.catId === input.catId && caller.invocationId === input.invocationId;
}

export async function createProactiveMemoryNudges(
  storage: Storage,
  readWindow: ReadOwnerWindow,
  registry: ReturnType<typeof createProactiveRegistry>,
) {
  const receipts = await storage.runWrite(() => createProactiveNudgeReceipts(storage.db));
  const groups = new Map<string, { until: number; result: Promise<Prepared | null> }>();
  const pending = new Map<string, Offer>();
  let closed = false;

  async function prepare(input: TurnInitPayload, caller: PluginActionContext, deadlineAt: number): Promise<Prepared | null> {
    const stillWorking = () => !closed && !caller.signal?.aborted && performance.now() < deadlineAt;
    const { ownerUserId, threadId, triggerMessage, presentationBudget } = input;
    const window = await readWindow({ endMessageId: triggerMessage.id, windowMs: candidatePolicy.windowMs });
    if (!stillWorking() || window.kind !== 'complete' || !window.rows.some((row) =>
      row.id === triggerMessage.id && row.threadId === threadId && row.occurredAt === window.untilInclusive)) return null;

    const resolve = registry(ownerUserId, caller.assertCurrent);
    const eligible = detectProactiveCandidates(window, stillWorking).flatMap((candidate) => {
      if (!stillWorking()) return [];
      try {
        const registryKind = resolve(candidate.phrase);
        return registryKind ? [{ ...candidate, registryKind }] : [];
      } catch {
        return [];
      }
    });
    if (!stillWorking() || !eligible.length) return null;
    const now = Date.now();
    // A group shares the first route's preparation, while each provider receives its own offer.
    const claim = await storage.runWrite(async () => {
      await caller.assertCurrent();
      caller.signal?.throwIfAborted();
      if (!stillWorking()) return [];
      return receipts.claim(ownerUserId, eligible, now, presentationBudget.maxChars);
    });
    const text = formatProactiveContext(claim.map(({ candidate }) => candidate));
    return text ? {
      text, window, claims: claim.map(({ claimId }) => claimId),
      expiresAt: Math.min(now + nudgeClaimLeaseMs, window.untilInclusive + candidatePolicy.windowMs),
    } : null;
  }

  function offered(input: TurnProviderSettlePayload, caller?: PluginActionContext) {
    const record = pending.get(scopeKey(input));
    return caller && matchesCaller(input, caller) && record?.sessionEpoch === input.sessionEpoch && record.attemptRef === input.attemptRef
      ? record : undefined;
  }

  return {
    async init(input: TurnInitPayload, caller: PluginActionContext): Promise<TurnInitResult> {
      // Leave time for the Worker result to cross the Host's 400 ms turn.init boundary.
      const deadlineAt = performance.now() + 350;
      const { ownerUserId, threadId, invocationId, triggerMessage, turnSignals, presentation, presentationBudget } = input;
      const { routeGroupId, lifecycleValidation } = turnSignals ?? {};
      if (closed || !matchesCaller(input, caller) || !routeGroupId || triggerMessage.origin !== 'human' ||
          caller.originTriggerMessageId !== triggerMessage.id || (!presentation && !lifecycleValidation)) return empty;
      const now = Date.now();
      const key = scopeKey(input);
      if (lifecycleValidation) {
        const record = pending.get(key);
        if (!record || record.sessionEpoch !== input.sessionEpoch || record.sourceId !== triggerMessage.id ||
            record.value.expiresAt <= now) return empty;
        const ref = record.value.opaqueRef;
        if (!lifecycleValidation.fragments.some(({ id, presentationKey, opaqueRefs }) =>
          id === ref && presentationKey === ref && opaqueRefs.includes(ref))) return empty;
        const current = await readWindow({ endMessageId: triggerMessage.id, windowMs: candidatePolicy.windowMs });
        const expected = record.prepared.window;
        if (current.kind !== 'complete' || current.untilInclusive !== expected.untilInclusive ||
            current.rows.length !== expected.rows.length ||
            !current.rows.every((row, index) => {
              const before = expected.rows[index];
              return row.id === before.id && row.threadId === before.threadId && row.occurredAt === before.occurredAt && row.text === before.text;
            })) return empty;
        await caller.assertCurrent();
        caller.signal?.throwIfAborted();
        return { fragments: [{ id: ref, presentationKey: ref, tier: 'context', text: record.prepared.text, sourceRefs: [ref] }] };
      }

      if (!presentation || !presentationBudget.maxFragments || !presentationBudget.maxChars) return empty;
      for (const [id, group] of groups) if (group.until <= now) groups.delete(id);
      for (const [id, offer] of pending) if (offer.value.expiresAt <= now) pending.delete(id);
      const groupKey = JSON.stringify([ownerUserId, threadId, triggerMessage.id, routeGroupId]);
      let group = groups.get(groupKey);
      if (!group) {
        group = { until: now + nudgeClaimLeaseMs, result: prepare(input, caller, deadlineAt) };
        groups.set(groupKey, group);
      }
      const prepared = await group.result;
      if (!prepared || performance.now() >= deadlineAt ||
          prepared.text.length > presentationBudget.maxChars || prepared.expiresAt <= Date.now()) return empty;
      await caller.assertCurrent();
      caller.signal?.throwIfAborted();
      if (closed) return empty;

      const subjectKey = 'proactive-memory:' + triggerMessage.id;
      const asOf = { kind: 'as_of', value: prepared.window.untilInclusive } as const;
      const invalidator = { owner: 'owner_message_window', ref: triggerMessage.id + '@' + prepared.window.untilInclusive };
      const value: TurnPresentationOffer = {
        opaqueRef: randomUUID(), validFrom: now, expiresAt: prepared.expiresAt, revalidate: true,
        envelope: {
          candidate: { subjectKey, asOf, sourceTier: 'T0', requested: 'state', epistemicCeiling: 'mechanical_observation', invalidator },
          segments: { state: prepared.text },
          admission: {
            opportunityId: subjectKey, opportunityKind: 'recall', producerOwner: 'owner_message',
            consumerScope: { kind: 'invocation', ownerUserId, threadId, invocationId }, entryVersion: 'F282.frequency.v1',
            subjectKey, asOf, sourceRefs: [triggerMessage.id], eligibleSurfaces: ['dynamic_context'],
            presentationPolicyRef: 'F282.OwnerMessageFrequency', tokenBudget: presentationBudget.maxChars,
            dedupeKey: subjectKey, expiresAt: prepared.expiresAt, invalidators: [invalidator], epistemicCeiling: 'mechanical_observation',
          },
        },
      };
      pending.set(key, { attemptRef: presentation.attemptRef, sessionEpoch: input.sessionEpoch,
        sourceId: triggerMessage.id, prepared, value });
      return { fragments: [], presentationPlan: { attemptRef: presentation.attemptRef, offers: [value], omitted: [] } };
    },
    offeredRef(input: TurnProviderSettlePayload, caller?: PluginActionContext) {
      return offered(input, caller)?.value.opaqueRef;
    },
    async settle(input: TurnProviderSettlePayload, caller: PluginActionContext) {
      const record = offered(input, caller);
      const { delivery } = input;
      if (!record || !delivery || !input.deliveredRefs.includes(record.value.opaqueRef) ||
          delivery.occurredAt < record.value.validFrom || delivery.occurredAt >= record.value.expiresAt) return { settledRefs: [] };
      const key = scopeKey(input);
      return storage.runWrite(async () => {
        await caller.assertCurrent();
        caller.signal?.throwIfAborted();
        if (closed || pending.get(key) !== record) return { settledRefs: [] };
        receipts.finalize(record.prepared.claims, delivery.occurredAt);
        pending.delete(key);
        return { settledRefs: [record.value.opaqueRef] };
      });
    },
    ended(input: Scope, caller: PluginActionContext) {
      if (matchesCaller(input, caller)) pending.delete(scopeKey(input));
    },
    close() {
      closed = true;
      pending.clear();
      groups.clear();
    },
  };
}
