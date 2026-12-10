import { randomUUID } from 'node:crypto';
import type {
  InvocationObservedPayload,
  ObservedToolReference,
  TurnInitExecutionPayload,
  TurnInitResult,
  TurnPresentationOffer,
  TurnProviderSettleResult,
} from '@clowder-ai/plugin-contract';
import { isTurnProviderSettlePayload } from '@clowder-ai/plugin-contract/lifecycle-hooks';
import type { PluginActionContext, PluginMessagingHost, PluginThreadHost } from '@clowder-ai/plugin-sdk';
import { countOrdinaryTokens } from '../ordinary-token-counter.js';
import { contextWindowSignal, readSmartWindowQuery } from './cold-window-recall.js';

type Scope = Pick<InvocationObservedPayload, 'ownerUserId' | 'threadId' | 'catId' | 'invocationId'>;
type Surface = 'session_bootstrap' | 'cold_context';

export interface DeliveredContinuityRecall {
  surface: Surface;
  timestamp: number;
  query: string;
  references: readonly ObservedToolReference[];
}

interface PendingPointer {
  surface: Surface;
  offer: TurnPresentationOffer;
  query: string;
  references: readonly ObservedToolReference[];
}

function scopeKey({ ownerUserId, threadId, catId, invocationId }: Scope) {
  return JSON.stringify([ownerUserId, threadId, catId, invocationId]);
}

function pointer(surface: Surface, candidateCount: number) {
  const title = surface === 'cold_context' ? 'Related evidence' : 'Project Knowledge Recall';
  return [
    `[${title} — pointer only]`,
    `${candidateCount} 条启发式候选未展开正文（未经当前适用性校验，不构成真相源）。`,
    '需要时自行检索：cat_cafe_search_evidence（交原句或编号，精确编号同时返回图谱关系）。',
    `[/${title}]`,
  ].join('\n');
}

export function createContinuityRecall(
  owner: string,
  threads: Pick<PluginThreadHost, 'get'>,
  lookup: (query: string, caller: PluginActionContext, limit?: number) => Promise<readonly ObservedToolReference[]>,
  messages?: Pick<PluginMessagingHost, 'get'>,
) {
  const pending = new Map<string, {
    scope: string; epoch: number; expiresAt: number; pointers: PendingPointer[];
  }>();
  const delivered = new Map<string, DeliveredContinuityRecall[]>();
  const empty = { fragments: [] } satisfies TurnInitResult;
  const minimumBudget = (surface: Surface) => countOrdinaryTokens('\n' + pointer(surface, 1));

  return {
    async handle(input: TurnInitExecutionPayload, caller?: PluginActionContext): Promise<TurnInitResult | TurnProviderSettleResult> {
      if (caller?.userId !== owner || caller.userId !== input.ownerUserId || caller.threadId !== input.threadId ||
          caller.invocationId !== input.invocationId || caller.catId !== input.catId) return empty;
      const scope = scopeKey(input);
      if (isTurnProviderSettlePayload(input)) {
        const attempt = pending.get(input.attemptRef);
        const delivery = input.delivery;
        if (!attempt || attempt.scope !== scope || attempt.epoch !== input.sessionEpoch || !delivery ||
            delivery.occurredAt >= attempt.expiresAt) return { settledRefs: [] };
        const acknowledged = attempt.pointers.filter(({ offer }) =>
          delivery.occurredAt >= offer.validFrom && input.deliveredRefs.includes(offer.opaqueRef));
        if (!acknowledged.length) return { settledRefs: [] };
        await caller.assertCurrent();
        caller.signal?.throwIfAborted();
        pending.delete(input.attemptRef);
        const confirmed = delivered.get(scope) ?? [];
        confirmed.push(...acknowledged.map(({ query, references, surface }) => ({
          timestamp: delivery.occurredAt, query, references, surface,
        })));
        delivered.set(scope, confirmed);
        return { settledRefs: acknowledged.map(({ offer }) => offer.opaqueRef) };
      }
      if (!('triggerMessage' in input) || !input.presentation || input.turnSignals?.lifecycleValidation) return empty;

      const bootstrapBudget = input.turnSignals?.continuityOptionalTokenBudget;
      const eligibleBootstrap = typeof bootstrapBudget === 'number' && bootstrapBudget >= minimumBudget('session_bootstrap');
      const window = contextWindowSignal(input.turnSignals?.contextWindow);
      const eligibleWindow = messages && window.success && window.data.maxReferences > 0 &&
        window.data.tokenBudget >= minimumBudget('cold_context') ? window.data : undefined;
      if (!eligibleWindow && !eligibleBootstrap) return empty;
      await caller.assertCurrent();
      const thread = await threads.get(input.threadId);
      if (!thread || (thread.id !== 'default' && thread.createdBy !== owner)) return empty;
      const { title } = thread;

      const requests = [];
      if (eligibleBootstrap && title && title.length > 2) {
        requests.push({
          query: Promise.resolve(title), surface: 'session_bootstrap' as const,
          subjectKey: `continuity-title:${thread.id}`, tokenBudget: bootstrapBudget,
          caller, limit: 5,
        });
      }
      if (eligibleWindow && messages) {
        const timeout = AbortSignal.timeout(eligibleWindow.timeoutMs);
        const signal = caller.signal ? AbortSignal.any([caller.signal, timeout]) : timeout;
        requests.push({
          query: readSmartWindowQuery(input, eligibleWindow, title, messages),
          surface: 'cold_context' as const, subjectKey: eligibleWindow.subjectKey,
          tokenBudget: eligibleWindow.tokenBudget,
          caller: { ...caller, signal }, limit: eligibleWindow.maxReferences,
        });
      }
      const lookedUp = await Promise.allSettled(requests.map(async (request) => {
        const query = await request.query;
        return { ...request, query, references: query ? await lookup(query, request.caller, request.limit) : [] };
      }));
      await caller.assertCurrent();
      caller.signal?.throwIfAborted();
      const now = Date.now();
      const expiresAt = now + 120_000;
      const pointers: PendingPointer[] = [];
      for (const result of lookedUp) {
        if (result.status !== 'fulfilled') continue;
        const { surface, query, references, subjectKey, tokenBudget } = result.value;
        if (!references.length) continue;
        const text = pointer(surface, references.length);
        if (countOrdinaryTokens('\n' + text) > tokenBudget || text.length > input.presentationBudget.maxChars) continue;
        const asOf = { kind: 'as_of', value: thread.lastActiveAt } as const;
        const opaqueRef = randomUUID();
        const offer: TurnPresentationOffer = {
          opaqueRef, validFrom: now, expiresAt,
          envelope: {
            candidate: { subjectKey, asOf, sourceTier: 'T2', requested: 'pointer', epistemicCeiling: 'pointer' },
            segments: { pointer: text },
            admission: {
              opportunityId: opaqueRef,
              opportunityKind: 'recall',
              producerOwner: 'memory',
              consumerScope: { kind: 'invocation', ownerUserId: owner, threadId: input.threadId, invocationId: input.invocationId },
              entryVersion: 'continuity-reference-v1',
              subjectKey, asOf,
              sourceRefs: surface === 'cold_context' ? references.map(({ anchor }) => anchor) : [subjectKey],
              eligibleSurfaces: ['dynamic_context', 'pointer'],
              presentationPolicyRef: 'F296.OpportunityPresentation',
              tokenBudget,
              dedupeKey: subjectKey,
              expiresAt,
              invalidators: [{ owner: 'thread', ref: subjectKey }],
              epistemicCeiling: 'pointer',
            },
          },
        };
        pointers.push({ surface, offer, query, references });
      }
      if (!pointers.length) return empty;
      for (const [ref, previous] of pending) {
        if (previous.expiresAt <= now) pending.delete(ref);
      }
      pending.set(input.presentation.attemptRef, { scope, epoch: input.sessionEpoch, expiresAt, pointers });
      return { ...empty, presentationPlan: { attemptRef: input.presentation.attemptRef, offers: pointers.map(({ offer }) => offer), omitted: [] } };
    },
    observed(scope: Scope): readonly DeliveredContinuityRecall[] {
      return delivered.get(scopeKey(scope)) ?? [];
    },
    finish(scope: Scope) {
      delivered.delete(scopeKey(scope));
    },
    close() {
      pending.clear();
      delivered.clear();
    },
  };
}
