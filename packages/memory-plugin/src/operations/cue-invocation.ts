import { createHash } from 'node:crypto';
import {
  type CueEnvelopeV1,
  type CueInvocationDeliveryReceipt,
  type CueInvocationOmission,
  type CueInvocationPresentationEnvelope,
  type CueInvocationSeed,
  type MemoryCueInvocationPort,
  RECALL_OPPORTUNITY_CATALOG_VERSION,
  type RecallScopeV1,
  cueContextReservationSchema,
  cueEnvelopeV1Schema,
  cueInvocationDispatchSchema,
  cueInvocationOmissions,
  cuePresentationOmissionSchema,
} from '@clowder-ai/plugin-memory-contract/cue';
import { z } from 'zod';
import { MemoryCueEpisodeStore } from '../cue/MemoryCueEpisodeStore.js';
import { RECALL_RESOLVER_ADMISSION_V5 } from '../cue/MemoryCueResolverRegistry.js';
import { admitRecallOpportunity, getRecallOpportunityCatalogEntry } from '../cue/RecallOpportunityCatalog.js';
import { formatMemoryCues, renderMemoryCuePointer, renderThreadOpeningClue } from '../cue/format-memory-cues.js';
import type { MemoryHostPorts } from '../host-port.js';
import type { openMemoryStorage } from '../open-memory-storage.js';
import { appendNativeProfileOpening } from '../profile/native-profile-opening.js';

type Storage = Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'runWrite'>;
const openingPrimerPrefix = 'profile:opening-primer:';
const collectionPrefix = 'project-collection:';
const omissionReason = z.enum(cueInvocationOmissions);
const collectionCoordinate = z.object({ collectionId: z.string(), anchor: z.string(), binding: z.string() });

function sameScope(left: RecallScopeV1, right: RecallScopeV1) {
  return (
    left.ownerUserId === right.ownerUserId &&
    left.threadId === right.threadId &&
    left.invocationId === right.invocationId
  );
}

function contextSourceSeed(seed: CueInvocationSeed) {
  return seed.kind === 'fresh_context_sources' || seed.kind === 'authorized_task_sources';
}

function sourceIdentity(cue: CueEnvelopeV1, catId: string) {
  let { anchor } = cue.source;
  if (anchor.startsWith(collectionPrefix)) {
    try {
      const parsed = collectionCoordinate.safeParse(
        JSON.parse(Buffer.from(anchor.slice(collectionPrefix.length), 'base64url').toString('utf8')),
      );
      if (parsed.success) anchor = `${parsed.data.collectionId}:${parsed.data.anchor}`;
    } catch {
      // An index anchor without a collection coordinate still has a stable identity.
    }
  } else if (cue.resolverFamily === 'project_knowledge' && /^F\d+$/.test(anchor)) {
    anchor = `project:cat-cafe:${anchor}`;
  }
  const consumer =
    cue.resolverFamily === 'profile' || cue.resolverFamily === 'project_knowledge' ? `:consumer:${catId}` : '';
  return `memory-cue:${cue.resolverFamily}:${anchor}${consumer}`;
}

function opportunityId(seed: CueInvocationSeed, scope: RecallScopeV1, consumerCatId: string) {
  const identity =
    seed.kind === 'fresh_context_sources' || seed.kind === 'authorized_task_sources'
      ? [
          seed.kind,
          [scope.ownerUserId, consumerCatId, scope.threadId].join('::'),
          seed.payload.contextEpoch,
          JSON.stringify(seed.payload.evidence),
          seed.payload.sourceMessageId,
        ]
      : [seed.kind, seed.producer, scope.threadId, JSON.stringify(seed.payload)];
  return `memory-cue-opportunity-${createHash('sha256').update(identity.join('\0')).digest('hex').slice(0, 40)}`;
}

export function createCueInvocation(
  storage: Storage,
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  native: MemoryCueInvocationPort,
) {
  const episodes = new MemoryCueEpisodeStore(storage.db);
  return async (value: unknown, signal?: AbortSignal) => {
    const { operation } = cueInvocationDispatchSchema.parse(value);
    const { viewer, userId, threadId, invocationId } = await source.caller();
    const dispatch = await native.dispatchScope();
    if (viewer.type !== 'cat' || operation !== `cue.invocation.${dispatch.phase}`)
      throw new Error('memory_source_access_denied');
    const scope = { ownerUserId: userId, threadId, invocationId };
    const catId = viewer.catId;
    const recordOmissions = (
      opportunityId: string,
      reasons: readonly CueInvocationOmission[],
      occurredAt?: number,
    ) =>
      storage.runWrite(async () => {
        await source.assertCurrent();
        signal?.throwIfAborted();
        const scopeKey = [userId, catId, threadId].join('::');
        const append = storage.db.prepare(`
          UPDATE memory_cue_context_opportunities SET omissions_json =
            json_insert(omissions_json, '$[#]', json_object('reason', ?, 'at', ?))
          WHERE opportunity_id = ? AND scope_key = ? AND consumer_cat_id = ?
            AND json_array_length(omissions_json) < 100
        `);
        for (const reason of reasons)
          append.run(omissionReason.parse(reason), occurredAt ?? Date.now(), opportunityId, scopeKey, catId);
      });
    const checkReceipt = ({ cueId, event }: CueInvocationDeliveryReceipt) => {
      if (event.cueId !== cueId || event.consumerCatId !== catId || !sameScope(event.scope, scope))
        throw new Error('memory_source_access_denied');
    };
    await source.assertCurrent();
    signal?.throwIfAborted();

    if (dispatch.phase === 'reserve_context') {
      const { variant, evidence, contextEpoch, sourceMessageId, occurredAt, ingress, authorityDigest } =
        cueContextReservationSchema.parse(dispatch.reservation);
      if (ingress.sourceMessageId !== sourceMessageId ||
          (ingress.kind === 'owner') !== (variant === 'fresh_context_sources'))
        throw new Error('memory_source_access_denied');
      const seed = {
        occurredAt,
        payload: { sourceMessageId, contextEpoch, evidence },
        ...(variant === 'fresh_context_sources'
          ? { kind: variant, producer: 'context_epoch' } as const
          : { kind: variant, producer: 'task_action_custody' } as const),
      };
      const id = opportunityId(seed, scope, catId);
      const scopeKey = [userId, catId, threadId].join('::');
      await storage.runWrite(async () => {
        await source.assertCurrent();
        signal?.throwIfAborted();
        storage.db.prepare(`
          INSERT OR IGNORE INTO memory_cue_context_opportunities
          (opportunity_id, scope_key, context_epoch, source_message_id, consumer_cat_id, variant,
           evidence_json, occurred_at, expires_at, ingress_json, authority_digest)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          id, scopeKey, contextEpoch, sourceMessageId, catId, variant, JSON.stringify(evidence),
          occurredAt, occurredAt + 300_000, JSON.stringify(ingress), authorityDigest,
        );
      });
      return { recorded: true as const };
    }

    if (dispatch.phase === 'omit_context') {
      const { receipt, reason, occurredAt } = cuePresentationOmissionSchema.parse(dispatch.omission);
      checkReceipt(receipt);
      await recordOmissions(receipt.event.opportunityId, [reason], occurredAt);
      return { recorded: true as const };
    }

    if (dispatch.phase === 'validate') {
      checkReceipt(dispatch.receipt);
      const result = await native.validateCueSource({ receipt: dispatch.receipt });
      await source.assertCurrent();
      signal?.throwIfAborted();
      if (result.status === 'omitted') {
        await recordOmissions(dispatch.receipt.event.opportunityId, [result.reason]);
        return { current: false };
      }
      return { current: true };
    }

    if (dispatch.phase === 'presented') {
      if (dispatch.origin === 'profile_opening') {
        const receipt = dispatch.receipt;
        if (receipt.consumerCatId !== catId || !sameScope(receipt.scope, scope))
          throw new Error('memory_source_access_denied');
        await storage.runWrite(async () => {
          await source.assertCurrent();
          signal?.throwIfAborted();
          appendNativeProfileOpening(episodes, receipt);
        });
        return { recorded: true as const };
      }
      dispatch.receipts.forEach(checkReceipt);
      const { generationId, evidenceRef } = dispatch.confirmation;
      const scopeKey = [userId, catId, threadId].join('::');
      await storage.runWrite(async () => {
        await source.assertCurrent();
        signal?.throwIfAborted();
        const commitContext = storage.db.prepare(`
          UPDATE memory_cue_context_opportunities SET committed_generation_id = ?
          WHERE opportunity_id = ? AND scope_key = ? AND consumer_cat_id = ? AND committed_generation_id IS NULL
        `);
        storage.db.transaction(() => {
          for (const { cueId, event } of dispatch.receipts) {
            const hash = createHash('sha256')
              .update(['presented', cueId, invocationId, generationId, evidenceRef].join('\0'))
              .digest('hex')
              .slice(0, 40);
            const eventId = `memory-cue-presented-${hash}`;
            episodes.append({ ...event, eventId, idempotencyKey: eventId });
          }
          for (const opportunityId of new Set(dispatch.receipts.map(({ event }) => event.opportunityId))) {
            commitContext.run(generationId, opportunityId, scopeKey, catId);
          }
        }).immediate();
      });
      return { recorded: true as const };
    }

    const { now, seeds } = dispatch;
    const seen = new Set<string>();
    const segments: string[] = [];
    const admittedOpportunityIds: string[] = [];
    const omittedOpportunityIds: string[] = [];
    const presentationEnvelopes: CueInvocationPresentationEnvelope[] = [];
    for (const seed of seeds) {
      signal?.throwIfAborted();
      const id = opportunityId(seed, scope, catId);
      const opportunity = admitRecallOpportunity(
        { ...seed, v: 1, consumer: 'agent_route', scope, opportunityId: id },
        scope,
      );
      if (!opportunity) {
        omittedOpportunityIds.push(id);
        continue;
      }
      const entry = getRecallOpportunityCatalogEntry(opportunity);
      const expiresAt = seed.occurredAt + entry.expiresAfterMs;
      const dedupeKey = entry.dedupeKey(opportunity);
      if (now >= expiresAt || seen.has(dedupeKey)) {
        omittedOpportunityIds.push(id);
        continue;
      }
      seen.add(dedupeKey);
      const validateSource = contextSourceSeed(seed);
      const candidates: CueEnvelopeV1[] = [];
      for (const family of entry.resolverFamilies) {
        signal?.throwIfAborted();
        if (RECALL_RESOLVER_ADMISSION_V5[family] !== 'catalog') continue;
        const projected = await native
          .projectCueFamily({
            opportunity,
            family,
            expiresAt,
            now,
            ...(validateSource ? { contextReserveMs: 200 as const } : {}),
          })
          .catch((error: unknown) => {
            if (signal?.aborted) throw error;
            return { cues: [], omissions: ['source_unavailable' as const] };
          });
        await source.assertCurrent();
        signal?.throwIfAborted();
        if (projected.omissions.length) await recordOmissions(id, projected.omissions);
        candidates.push(
          ...projected.cues.flatMap((candidate) => {
            const parsed = cueEnvelopeV1Schema.safeParse(candidate);
            if (!parsed.success) return [];
            const cue = parsed.data;
            return cue.opportunityId === id &&
              cue.resolverFamily === family &&
              cue.expiresAt === expiresAt &&
              sameScope(cue.scope, scope)
              ? [cue]
              : [];
          }),
        );
      }

      const selected = formatMemoryCues(candidates.slice(0, entry.maxCues), {
        maxTokens: entry.maxPromptTokens,
        pointerOnly: seed.kind !== 'thread_opened',
      });
      if (!selected.text) {
        omittedOpportunityIds.push(id);
        continue;
      }
      segments.push(selected.text);
      admittedOpportunityIds.push(id);
      const entryVersion = `recall-catalog:${RECALL_OPPORTUNITY_CATALOG_VERSION}:${entry.kind}:${entry.producer}`;
      const consumerScope = { kind: 'invocation' as const, ...scope };
      presentationEnvelopes.push(
        ...selected.cues.map((cue): CueInvocationPresentationEnvelope => {
          const subjectKey = sourceIdentity(cue, catId);
          const { anchor, revision } = cue.source;
          const isProfileOpening =
            seed.kind === 'fresh_context_sources' &&
            cue.resolverFamily === 'profile' &&
            anchor.startsWith(openingPrimerPrefix);
          const isOpeningClue =
            isProfileOpening || (seed.kind === 'thread_opened' && cue.resolverFamily === 'thread_overview');
          const cluePolicy = isProfileOpening ? 'F332.ProfileOpeningReference' : 'F321.ThreadOpeningClue';
          const invalidator = {
            owner: isProfileOpening ? 'profile_repository' : 'thread_overview',
            ref: `${anchor}@${revision}`,
          };
          const epistemicCeiling = isOpeningClue ? 'historical_clue' : 'pointer';
          const asOf = { kind: 'version' as const, value: revision };
          return {
            candidate: {
              subjectKey,
              asOf,
              sourceTier: 'T2',
              requested: isOpeningClue ? 'clue' : 'pointer',
              epistemicCeiling,
              ...(isOpeningClue
                ? {
                    historicalClueAdmission: {
                      entryVersion,
                      policyRef: cluePolicy,
                      sourceAnchor: anchor,
                      sourceRevision: revision,
                    },
                    invalidator,
                  }
                : {}),
            },
            segments: {
              pointer: renderMemoryCuePointer(cue),
              ...(isOpeningClue
                ? {
                    clue: isProfileOpening
                      ? `${cue.summary}\n${renderMemoryCuePointer(cue)}`
                      : renderThreadOpeningClue(cue),
                  }
                : {}),
            },
            admission: {
              opportunityId: id,
              opportunityKind: 'recall',
              producerOwner: seed.producer,
              consumerScope,
              entryVersion,
              subjectKey,
              asOf,
              sourceRefs: [anchor],
              eligibleSurfaces: ['dynamic_context', 'pointer'],
              presentationPolicyRef: isOpeningClue ? cluePolicy : 'F296.OpportunityPresentation',
              tokenBudget: entry.maxPromptTokens,
              dedupeKey,
              expiresAt,
              epistemicCeiling,
              invalidators: [
                ...cue.invalidators.map((ref) => ({ owner: seed.producer, ref })),
                ...(isOpeningClue ? [invalidator] : []),
              ],
            },
            receipt: {
              cueId: cue.cueId,
              event: {
                cueId: cue.cueId,
                opportunityId: id,
                scope,
                consumerCatId: catId,
                resolverFamily: cue.resolverFamily,
                sourceAnchor: anchor,
                sourceRevision: revision,
                axis: 'consumption',
                consumptionOutcome: 'presented',
                catalogVersion: cue.catalogVersion,
                resolverVersion: cue.resolverVersion,
                occurredAt: seed.occurredAt,
              },
            },
            validateSource,
          };
        }),
      );
    }
    await source.assertCurrent();
    signal?.throwIfAborted();
    return {
      promptSegment: segments.join('\n\n'),
      admittedOpportunityIds,
      omittedOpportunityIds,
      deliveryReceipts: presentationEnvelopes.map(({ receipt }) => receipt),
      presentationEnvelopes,
    };
  };
}
