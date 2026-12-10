import { createHash, randomUUID } from 'node:crypto';
import type { TurnInitPayload, TurnInitResult, TurnPresentationOffer, TurnProviderSettlePayload } from '@clowder-ai/plugin-contract';
import type { PluginActionContext, PluginThreadHost } from '@clowder-ai/plugin-sdk';
import type { CueEnvelopeV1 } from '@clowder-ai/plugin-memory-contract/cue';
import type { createThreadOverviewRepository } from '../curation/thread-overview-repository.js';
import { renderMemoryCuePointer, renderThreadOpeningClue } from '../cue/format-memory-cues.js';
import type { MemoryCueDrillHandleService } from '../cue/MemoryCueDrillHandleService.js';
import type { MemoryCueEpisodeStore } from '../cue/MemoryCueEpisodeStore.js';
import { buildCueEnvelope } from '../cue/MemoryCueResolverRegistry.js';
import { admitRecallOpportunity, getRecallOpportunityCatalogEntry } from '../cue/RecallOpportunityCatalog.js';
import type { openMemoryStorage } from '../open-memory-storage.js';
import { createEvidenceReader } from './evidence-database.js';
import { buildProgressiveFtsQueries, chineseDocumentWords } from './fts.js';
import { THREAD_OVERVIEW_ANCHOR } from './thread-overview.js';

type Scope = Pick<TurnInitPayload, 'ownerUserId' | 'catId' | 'threadId' | 'invocationId'>;
type Slot = { cue: CueEnvelopeV1; offer: TurnPresentationOffer; threadId: string };
type Pending = { attemptRef: string; sessionEpoch: number; sourceRevision: string; expiresAt: number; slots: Slot[] };
type Storage = Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'runWrite'>;
const empty = { fragments: [] } satisfies TurnInitResult;
const policyRef = 'F321.ThreadOpeningClue';

function scopeKey({ ownerUserId, catId, threadId, invocationId }: Scope) {
  return JSON.stringify([ownerUserId, catId, threadId, invocationId]);
}

function isCaller(scope: Scope, caller: PluginActionContext) {
  return caller.ownerAuthProvenance === 'strict' && !caller.signal?.aborted &&
    caller.userId === scope.ownerUserId && caller.catId === scope.catId &&
    caller.threadId === scope.threadId && caller.invocationId === scope.invocationId;
}

export function createThreadOverviewOpening(
  storage: Storage,
  ownerUserId: string,
  threads: Pick<PluginThreadHost, 'get' | 'history'>,
  repository: Pick<ReturnType<typeof createThreadOverviewRepository>, 'read'>,
  { handles, episodes }: { handles: Pick<MemoryCueDrillHandleService, 'issue'>; episodes: Pick<MemoryCueEpisodeStore, 'append' | 'listByInvocation'> },
  enabled: () => boolean,
) {
  const evidence = createEvidenceReader(storage.db);
  const pending = new Map<string, Pending>();
  let closed = false;

  async function opening(input: TurnInitPayload, signal: AbortSignal) {
    const { threadId, triggerMessage } = input;
    const [thread, inspected] = await Promise.all([
      threads.get(threadId),
      threads.history?.(threadId, { kind: 'inspect', messageId: triggerMessage.id }),
    ]);
    signal.throwIfAborted();
    const message = inspected?.kind === 'inspect' && inspected.published ? inspected.message : null;
    if (thread?.createdBy !== ownerUserId || thread.systemManaged || !message ||
        message.id !== triggerMessage.id || message.threadId !== threadId || message.userId !== ownerUserId ||
        message.catId !== null || message.source || message.from?.kind !== 'user') return null;
    let after: string | undefined;
    for (;;) {
      const page = await threads.history?.(threadId, { kind: 'forward', after, limit: 200, includeQueuedUserMessages: true });
      signal.throwIfAborted();
      if (page?.kind !== 'forward') return null;
      const first = page.scanned.find((row) => row.ownerAuthored);
      if (first) return first.id === message.id ? message : null;
      const last = page.scanned.at(-1);
      if (!last || !page.scanIncomplete || page.scanned.some((row) => row.id === message.id)) return null;
      after = last.cursor;
    }
  }

  function offered(input: TurnProviderSettlePayload, caller?: PluginActionContext) {
    const record = pending.get(scopeKey(input));
    return caller && isCaller(input, caller) && record?.sessionEpoch === input.sessionEpoch && record.attemptRef === input.attemptRef
      ? record : undefined;
  }

  async function currentSlots(slots: Slot[], now: number, signal: AbortSignal) {
    const checked = await Promise.all(slots.filter(({ offer }) => offer.expiresAt > now).map(async (slot) => {
      const current = await repository.read(slot.threadId, signal);
      return current?.revision === slot.cue.source.revision ? slot : null;
    }));
    return checked.filter((slot) => slot !== null);
  }

  return {
    async init(input: TurnInitPayload, caller: PluginActionContext): Promise<TurnInitResult> {
      const { catId, threadId, invocationId, triggerMessage, turnSignals, sessionEpoch, presentation, presentationBudget } = input;
      const validation = turnSignals?.lifecycleValidation;
      if (closed || input.ownerUserId !== ownerUserId || !isCaller(input, caller) ||
          triggerMessage.id !== caller.originTriggerMessageId || triggerMessage.origin !== 'human' ||
          !turnSignals?.ownerInput || !enabled() || (!presentation && !validation)) return empty;
      const signal = caller.signal ?? AbortSignal.timeout(400);
      await caller.assertCurrent();
      const message = await opening(input, signal);
      if (!message) return empty;
      const key = scopeKey(input);
      const now = Date.now();
      const previous = pending.get(key);
      const currentOpening = previous?.sessionEpoch === sessionEpoch && previous.sourceRevision === message.sourceRevision;
      if (validation) {
        if (!currentOpening) return empty;
        const relevant = previous.slots.filter(({ offer: { opaqueRef: ref } }) =>
          validation.fragments.some(({ id, presentationKey, opaqueRefs }) => id === ref && presentationKey === ref && opaqueRefs.includes(ref)));
        const slots = await currentSlots(relevant, now, signal);
        await caller.assertCurrent();
        signal.throwIfAborted();
        return { fragments: slots.map(({ cue, offer: { opaqueRef: ref } }) => ({
          id: ref, presentationKey: ref, tier: 'context', text: renderThreadOpeningClue(cue), sourceRefs: [ref],
        })) };
      }
      for (const [attempt, record] of pending) {
        if (record.expiresAt <= now) pending.delete(attempt);
      }
      if (!presentation || presentationBudget.maxFragments === 0 || presentationBudget.maxChars === 0) return empty;

      const scope = { ownerUserId, threadId, invocationId };
      const payload = { sourceMessageId: message.id };
      const kind = 'thread_opened';
      const producer = 'owner_message';
      const opportunityId = 'memory-cue-opportunity-' + createHash('sha256')
        .update([kind, producer, threadId, JSON.stringify(payload)].join('\0')).digest('hex').slice(0, 40);
      const queued = turnSignals.ownerInput === 'queued';
      if (queued && episodes.listByInvocation(ownerUserId, threadId, invocationId).some((event) =>
        event.opportunityId === opportunityId && event.consumerCatId === catId &&
        event.axis === 'consumption' && event.consumptionOutcome === 'presented')) return empty;
      if (queued && previous) {
        if (!currentOpening || previous.expiresAt <= now) return empty;
        const slots = await currentSlots(previous.slots, now, signal);
        await caller.assertCurrent();
        signal.throwIfAborted();
        if (pending.get(key) !== previous || closed || !enabled()) return empty;
        pending.set(key, { ...previous, attemptRef: presentation.attemptRef, slots });
        return slots.length
          ? { fragments: [], presentationPlan: { attemptRef: presentation.attemptRef, offers: slots.map((slot) => slot.offer), omitted: [] } }
          : empty;
      }

      const query = message.content.trim().slice(0, 512);
      const searches = buildProgressiveFtsQueries(chineseDocumentWords(query)?.join(' ') ?? query);
      const anchors = [...new Set(searches.flatMap((search) => evidence.fts(search, {
        kind: 'thread', excludeSessionAndThread: false, threadAnchor: undefined,
        dateFrom: undefined, dateTo: undefined, includePullOnly: false,
      }, 12).map(({ anchor }) => anchor)))];
      const opportunity = admitRecallOpportunity({
        v: 1, kind, producer, consumer: 'agent_route', scope, payload, opportunityId, occurredAt: now,
      }, scope);
      if (!opportunity) return empty;
      const { maxCues, maxPromptTokens, expiresAfterMs } = getRecallOpportunityCatalogEntry(opportunity);
      const expiresAt = now + expiresAfterMs;
      const records = await Promise.all(anchors
        .filter((anchor) => anchor.startsWith('thread-') && anchor !== 'thread-' + threadId)
        .slice(0, 12).map((anchor) => repository.read(anchor.slice('thread-'.length), signal)));
      await caller.assertCurrent();
      signal.throwIfAborted();
      if (closed || !enabled()) return empty;

      const slots: Slot[] = [];
      let remainingChars = presentationBudget.maxChars;
      for (const record of records) {
        if (!record || slots.length >= Math.min(maxCues, presentationBudget.maxFragments)) continue;
        const anchor = THREAD_OVERVIEW_ANCHOR + record.threadId;
        const revision = record.revision;
        const cue = buildCueEnvelope({
          opportunity, family: 'thread_overview', resolverVersion: 1,
          whyNow: 'This historical overview matches the opening request.',
          source: {
            title: record.title.slice(0, 160),
            summary: record.summary.slice(0, 500) + '\n来源：' + record.sources.slice(0, 6)
              .map((ref) => ref.threadId + '#' + ref.messageId).join('，'),
            anchor, revision, visibility: 'owner_private', drillFamily: 'thread_overview',
          },
          context: { now, expiresAt, consumerCatId: catId, createDrillHandle: (coordinate) => handles.issue(coordinate) },
        });
        const clue = renderThreadOpeningClue(cue);
        if (clue.length > remainingChars) continue;
        remainingChars -= clue.length;
        const subjectKey = 'memory-cue:thread_overview:' + anchor;
        const asOf = { kind: 'version', value: revision } as const;
        const invalidator = { owner: 'thread_overview', ref: anchor + '@' + revision };
        const entryVersion = 'recall-catalog:' + cue.catalogVersion + ':thread_opened:owner_message';
        const epistemicCeiling = 'historical_clue';
        slots.push({ cue, threadId: record.threadId, offer: {
          opaqueRef: randomUUID(), validFrom: now, expiresAt, revalidate: true,
          envelope: {
            candidate: {
              subjectKey, asOf, sourceTier: 'T2', requested: 'clue', epistemicCeiling, invalidator,
              historicalClueAdmission: { entryVersion, policyRef, sourceAnchor: anchor, sourceRevision: revision },
            },
            segments: { clue, pointer: renderMemoryCuePointer(cue) },
            admission: {
              opportunityId, opportunityKind: 'recall', producerOwner: producer, consumerScope: { kind: 'invocation', ...scope },
              entryVersion, subjectKey, asOf, sourceRefs: [anchor], eligibleSurfaces: ['dynamic_context', 'pointer'],
              presentationPolicyRef: policyRef, tokenBudget: maxPromptTokens,
              dedupeKey: subjectKey, expiresAt, invalidators: [invalidator], epistemicCeiling,
            },
          },
        } });
      }
      if (queued || slots.length) {
        pending.set(key, { attemptRef: presentation.attemptRef, sessionEpoch, sourceRevision: message.sourceRevision, expiresAt, slots });
      }
      if (!slots.length) return empty;
      return { fragments: [], presentationPlan: { attemptRef: presentation.attemptRef, offers: slots.map((slot) => slot.offer), omitted: [] } };
    },
    offeredRefs(input: TurnProviderSettlePayload, caller?: PluginActionContext) {
      return offered(input, caller)?.slots.map(({ offer }) => offer.opaqueRef) ?? [];
    },
    async settle(input: TurnProviderSettlePayload, caller: PluginActionContext) {
      const record = offered(input, caller);
      const { delivery } = input;
      const key = scopeKey(input);
      if (!record || !delivery) return { settledRefs: [] };
      const delivered = record.slots.filter(({ offer }) => input.deliveredRefs.includes(offer.opaqueRef) &&
        delivery.occurredAt >= offer.validFrom && delivery.occurredAt < offer.expiresAt);
      return storage.runWrite(async () => {
        await caller.assertCurrent();
        caller.signal?.throwIfAborted();
        if (pending.get(key) !== record) return { settledRefs: [] };
        storage.db.transaction(() => {
          for (const { cue } of delivered) {
            const id = 'memory-cue-presented-' + createHash('sha256')
              .update([cue.cueId, input.invocationId, input.catId, delivery.generationId].join('\0')).digest('hex').slice(0, 40);
            episodes.append({
              eventId: id, idempotencyKey: id, axis: 'consumption', consumptionOutcome: 'presented',
              cueId: cue.cueId, opportunityId: cue.opportunityId, scope: cue.scope, consumerCatId: input.catId,
              resolverFamily: cue.resolverFamily, catalogVersion: cue.catalogVersion, resolverVersion: cue.resolverVersion,
              sourceAnchor: cue.source.anchor, sourceRevision: cue.source.revision, occurredAt: delivery.occurredAt,
            });
          }
        }).immediate();
        pending.delete(key);
        return { settledRefs: delivered.map(({ offer }) => offer.opaqueRef) };
      });
    },
    ended(input: Scope, caller: PluginActionContext) {
      if (!isCaller(input, caller)) return;
      pending.delete(scopeKey(input));
    },
    close() {
      closed = true;
      pending.clear();
    },
  };
}
