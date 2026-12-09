import { createHash, randomUUID } from 'node:crypto';
import type {
  TurnInitPayload,
  TurnPresentationOffer,
  TurnPresentationPlan,
  TurnProviderSettlePayload,
  TurnProviderSettleResult,
} from '@clowder-ai/plugin-contract';
import type { PluginActionContext } from '@clowder-ai/plugin-sdk';
import { matchExplicitApprovedTasteTrigger } from './ExplicitApprovedTasteTriggerCatalog.js';
import { formatMemoryCues } from './format-memory-cues.js';
import type { MemoryCueDrillHandleService } from './MemoryCueDrillHandleService.js';
import type { MemoryCueEpisodeStore } from './MemoryCueEpisodeStore.js';
import { admitRecallOpportunity, getRecallOpportunityCatalogEntry } from './RecallOpportunityCatalog.js';
import { TasteCueResolver } from './resolvers/TasteCueResolver.js';
import type { CanonicalTasteMemoryCueSource } from './sources/TasteMemoryCueSource.js';

type Scope = Pick<TurnInitPayload, 'ownerUserId' | 'catId' | 'threadId' | 'invocationId'>;
type TasteInit = Pick<
  TurnInitPayload,
  keyof Scope | 'triggerMessage' | 'sessionEpoch' | 'presentation' | 'presentationBudget'
>;
type Cue = Awaited<ReturnType<TasteCueResolver['resolve']>>[number];

function scopeKey({ ownerUserId, catId, threadId, invocationId }: Scope): string {
  return JSON.stringify([ownerUserId, catId, threadId, invocationId]);
}

function isCaller(scope: Scope, caller: PluginActionContext | undefined): caller is PluginActionContext {
  return (
    caller?.userId === scope.ownerUserId &&
    caller.catId === scope.catId &&
    caller.threadId === scope.threadId &&
    caller.invocationId === scope.invocationId &&
    !caller.signal?.aborted
  );
}

function ownerTasteTrigger(message: TurnInitPayload['triggerMessage'], sourceId: string | undefined) {
  if (message.origin !== 'human' || message.id !== sourceId) return null;
  const lines = message.text.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim().length > 0);
  if (start >= 0 && /^>\s*L0 Staging Layer\b/.test(lines[start])) {
    let end = lines.findIndex((line, index) => index > start && /^---+$/.test(line.trim()));
    if (end < 0) {
      end = start;
      while (lines[end + 1]?.startsWith('>')) end += 1;
    }
    lines.splice(start, end - start + 1);
  }
  return matchExplicitApprovedTasteTrigger(
    lines
      .join('\n')
      .replace(/\[导航\][\s\S]*?\[\/导航\]/g, '')
      .replace(/\[对话历史[^\]]*\][\s\S]*?\[\/对话历史\]/g, '')
      .replace(/^\[System:.*\]$|^Identity:.*$|^📨.*$/gm, ''),
  );
}

export function createTasteTurnPresentation(deps: {
  readonly taste: CanonicalTasteMemoryCueSource;
  readonly handles: Pick<MemoryCueDrillHandleService, 'issue'>;
  readonly episodes: Pick<MemoryCueEpisodeStore, 'append'>;
  readonly runWrite: <T>(operation: () => Promise<T>) => Promise<T>;
  readonly now?: () => number;
}) {
  const now = deps.now ?? Date.now;
  const resolver = new TasteCueResolver(deps.taste);
  const pending = new Map<
    string,
    {
      scope: string;
      sessionEpoch: number;
      cue: Cue;
      offer: TurnPresentationOffer;
    }
  >();
  let closed = false;

  function findOffer(input: TurnProviderSettlePayload, caller?: PluginActionContext) {
    const slot = pending.get(input.attemptRef);
    return isCaller(input, caller) && slot?.scope === scopeKey(input) && slot.sessionEpoch === input.sessionEpoch
      ? slot
      : undefined;
  }

  return {
    offeredRef(input: TurnProviderSettlePayload, caller?: PluginActionContext) {
      return findOffer(input, caller)?.offer.opaqueRef;
    },
    async prepare(input: TasteInit, caller?: PluginActionContext): Promise<TurnPresentationPlan | undefined> {
      const {
        triggerMessage,
        presentation,
        presentationBudget,
        sessionEpoch,
        catId,
        ownerUserId,
        threadId,
        invocationId,
      } = input;
      if (
        closed ||
        !presentation ||
        !isCaller(input, caller) ||
        presentationBudget.maxFragments <= 0 ||
        presentationBudget.maxChars <= 0
      )
        return;
      const trigger = ownerTasteTrigger(triggerMessage, caller.originTriggerMessageId);
      if (!trigger) return;

      await caller.assertCurrent();
      const at = now();
      const scope = { ownerUserId, threadId, invocationId };
      const kind = 'approved_taste_invoked';
      const producer = 'owner_message';
      const payload = { triggerKey: trigger.triggerKey, sourceMessageId: triggerMessage.id };
      const hash = createHash('sha256')
        .update([kind, producer, threadId, JSON.stringify(payload)].join('\0'))
        .digest('hex')
        .slice(0, 40);
      const opportunity = admitRecallOpportunity(
        {
          v: 1,
          kind,
          producer,
          scope,
          payload,
          consumer: 'agent_route',
          occurredAt: at,
          opportunityId: `memory-cue-opportunity-${hash}`,
        },
        scope,
      );
      if (!opportunity) return;
      const entry = getRecallOpportunityCatalogEntry(opportunity);
      const expiresAt = at + entry.expiresAfterMs;
      const cues = await resolver.resolve(opportunity, {
        now: at,
        expiresAt,
        consumerCatId: catId,
        signal: caller.signal,
        createDrillHandle: (coordinate) => deps.handles.issue(coordinate),
      });
      await caller.assertCurrent();
      caller.signal?.throwIfAborted();
      if (closed) return;
      const { cues: selected, text } = formatMemoryCues(cues.slice(0, entry.maxCues), {
        maxTokens: entry.maxPromptTokens,
        pointerOnly: true,
      });
      const [cue] = selected;
      if (!cue || text.length > presentationBudget.maxChars) return;

      const { anchor, revision } = cue.source;
      const subjectKey = `memory-cue:taste:${anchor}`;
      const asOf = { kind: 'version', value: revision } as const;
      const offer: TurnPresentationOffer = {
        opaqueRef: randomUUID(),
        validFrom: at,
        expiresAt,
        envelope: {
          candidate: { subjectKey, asOf, sourceTier: 'T2', requested: 'pointer', epistemicCeiling: 'pointer' },
          segments: { pointer: text },
          admission: {
            opportunityId: cue.opportunityId,
            opportunityKind: 'recall',
            producerOwner: producer,
            consumerScope: { kind: 'invocation', ...scope },
            entryVersion: `recall-catalog:${cue.catalogVersion}:${kind}:${producer}`,
            subjectKey,
            asOf,
            sourceRefs: [anchor],
            eligibleSurfaces: ['dynamic_context', 'pointer'],
            presentationPolicyRef: 'F296.OpportunityPresentation',
            tokenBudget: entry.maxPromptTokens,
            dedupeKey: entry.dedupeKey(opportunity),
            expiresAt,
            invalidators: cue.invalidators.map((ref) => ({ owner: producer, ref })),
            epistemicCeiling: 'pointer',
          },
        },
      };
      pending.forEach(({ offer }, attemptRef) => {
        if (offer.expiresAt <= at) pending.delete(attemptRef);
      });
      pending.set(presentation.attemptRef, { scope: scopeKey(input), sessionEpoch, cue, offer });
      return { attemptRef: presentation.attemptRef, offers: [offer], omitted: [] };
    },

    async settle(input: TurnProviderSettlePayload, caller?: PluginActionContext): Promise<TurnProviderSettleResult> {
      const slot = findOffer(input, caller);
      const { delivery } = input;
      if (
        !caller ||
        !slot ||
        !delivery ||
        !input.deliveredRefs.includes(slot.offer.opaqueRef) ||
        delivery.occurredAt < slot.offer.validFrom ||
        delivery.occurredAt >= slot.offer.expiresAt
      )
        return { settledRefs: [] };
      await caller.assertCurrent();
      const { cue, offer } = slot;
      const { anchor, revision } = cue.source;
      const current = await deps.taste.read({ ownerUserId: input.ownerUserId, anchor, expectedRevision: revision });
      if (current.status !== 'ok') return { settledRefs: [] };
      return deps.runWrite(async () => {
        await caller.assertCurrent();
        caller.signal?.throwIfAborted();
        if (pending.get(input.attemptRef) !== slot) return { settledRefs: [] };
        const hash = createHash('sha256')
          .update(
            [
              cue.scope.ownerUserId,
              cue.scope.threadId,
              cue.scope.invocationId,
              input.catId,
              cue.cueId,
              delivery.generationId,
            ].join('\0'),
          )
          .digest('hex')
          .slice(0, 40);
        const eventId = `memory-cue-presented-${hash}`;
        deps.episodes.append({
          eventId,
          idempotencyKey: eventId,
          cueId: cue.cueId,
          opportunityId: cue.opportunityId,
          scope: cue.scope,
          consumerCatId: input.catId,
          resolverFamily: cue.resolverFamily,
          sourceAnchor: anchor,
          sourceRevision: revision,
          catalogVersion: cue.catalogVersion,
          resolverVersion: cue.resolverVersion,
          axis: 'consumption',
          consumptionOutcome: 'presented',
          occurredAt: delivery.occurredAt,
        });
        pending.delete(input.attemptRef);
        return { settledRefs: [offer.opaqueRef] };
      });
    },

    ended(input: Scope, caller?: PluginActionContext) {
      if (!isCaller(input, caller)) return;
      const scope = scopeKey(input);
      for (const [attemptRef, slot] of pending) {
        if (slot.scope === scope) pending.delete(attemptRef);
      }
    },

    close() {
      closed = true;
      pending.clear();
    },
  };
}
