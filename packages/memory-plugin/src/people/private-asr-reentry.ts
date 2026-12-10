import {
  asrPersonMemoryDynamicSceneEntryV1Schema,
  type AsrPersonMemoryDynamicSceneEntryV1,
  type DeferredPersonMemoryReceipt,
} from '@clowder-ai/plugin-memory-contract/people';
import { isDeepStrictEqual } from 'node:util';
import type { createPrivateWriteOpportunities } from './private-write-opportunities.js';

type Origin = NonNullable<DeferredPersonMemoryReceipt['originMessageRef']>;
type Scene = AsrPersonMemoryDynamicSceneEntryV1;
type Prior = NonNullable<DeferredPersonMemoryReceipt['writeOpportunityReceipt']>;
type Opportunities = Pick<ReturnType<typeof createPrivateWriteOpportunities>, 'readLineageStates' | 'closeDeferredReentry'>;
export type ReentryAnnotationRead = (ref: Origin) => Promise<{
  userId: string;
  author: string;
  annotations: readonly unknown[];
} | null>;
type TerminalReason = Parameters<Opportunities['closeDeferredReentry']>[3];

function opportunityId(dedupeLineage: string, generation: number) {
  const head = 'write_lineage_'.length;
  return 'write_opp_' + dedupeLineage.slice(head, head + 24) + generation.toString(16).padStart(8, '0');
}

export function projectOpportunitySourceRefs(opportunity: Scene['opportunity']) {
  return opportunity.sourceCoordinates.map(({ artifactId, sourceRevision, speaker, segment }) => ({
    artifactId, sourceRevision, attributionRevision: speaker.attributionRevision,
    segmentStart: segment.start, segmentEnd: segment.end,
  }));
}

function originalOpportunity(input: { ownerUserId: string; threadId: string }, prior: Prior, annotations: readonly unknown[]) {
  return annotations.flatMap((value) => {
    const result = asrPersonMemoryDynamicSceneEntryV1Schema.safeParse(value);
    if (!result.success) return [];
    const { opportunity } = result.data;
    return opportunity.scope.ownerUserId === input.ownerUserId && opportunity.scope.threadId === input.threadId &&
      opportunity.reflexId === prior.reflexId && opportunity.reflexVersion === prior.reflexVersion &&
      opportunity.dedupeLineage === prior.dedupeLineage && opportunityId(prior.dedupeLineage, 1) === opportunity.opportunityId &&
      opportunity.generation === 1 && prior.opportunityId === opportunityId(prior.dedupeLineage, prior.generation) &&
      opportunity.expiresAt === prior.expiresAt && opportunity.rearmPredicate === prior.rearmPredicate &&
      opportunity.destination.proposalContract === prior.destinationProposalContract &&
      isDeepStrictEqual(projectOpportunitySourceRefs(opportunity), prior.sourceRefs) ? [opportunity] : [];
  })[0];
}

export async function preparePrivateAsrReentry(
  receipt: DeferredPersonMemoryReceipt,
  target: { catId: string; threadId: string },
  read: ReentryAnnotationRead,
  opportunities: Opportunities,
  now: number,
): Promise<{ kind: 'prepared'; scene: Scene } | { kind: 'retry_later' } | { kind: 'terminal'; reason: TerminalReason }> {
  const { originMessageRef: origin, writeOpportunityReceipt: prior, writeOpportunityLineage: lineage, ownerUserId } = receipt;
  if (!origin || !prior || !lineage || prior.state !== 'deferred') return { kind: 'retry_later' };
  const source = await read(origin);
  if (!source) return { kind: 'terminal', reason: 'source_forgotten' };
  if (source.author !== 'user' || source.userId !== ownerUserId) return { kind: 'terminal', reason: 'scope_revoked' };
  const original = originalOpportunity({ ownerUserId, threadId: origin.threadId }, prior, source.annotations);
  if (!original) return { kind: 'terminal', reason: 'source_corrected' };
  const state = opportunities.readLineageStates(ownerUserId, [lineage.dedupeLineage]).get(lineage.dedupeLineage);
  const current = state?.terminalGenerations.get(lineage.generation);
  const generation = lineage.generation + 1;
  if (state?.invalidatedReason || (current && current !== 'defer') ||
    state?.terminalGenerations.has(generation) || generation > 0xffff_ffff) return { kind: 'terminal', reason: 'terminal' };
  if (!current || now < prior.eligibleAt) return { kind: 'retry_later' };
  if (now >= prior.expiresAt) return { kind: 'terminal', reason: 'expired' };
  return { kind: 'prepared', scene: asrPersonMemoryDynamicSceneEntryV1Schema.parse({
    v: 1, kind: 'memory_write_opportunity', surface: 'dynamic_context',
    opportunity: {
      ...original, opportunityId: opportunityId(lineage.dedupeLineage, generation), generation, eligibleAt: now,
      scope: { ownerUserId, threadId: target.threadId },
      consumer: { kind: 'cat', catId: target.catId },
    },
  }) };
}

export async function readPrivateAsrReentryCandidates(
  store: Pick<ReturnType<typeof import('./people-private-deferred-store.js').createPrivateDeferredReceipts>, 'readReentryCandidates'>,
  input: { ownerUserId: string; threadId: string; catId: string; originTriggerMessageId: string; now: number },
  read: ReentryAnnotationRead,
  opportunities: Opportunities,
) {
  const { ownerUserId, threadId, catId, originTriggerMessageId, now } = input;
  const bound = store.readReentryCandidates({
    ownerUserId, processingThreadId: threadId, processorCatId: catId, processingMessageId: originTriggerMessageId, now,
  });
  return (await Promise.all(bound.map(async ({ receipt, payload }) => {
    const original = receipt.originMessageRef;
    if (!original) return [];
    const stored = asrPersonMemoryDynamicSceneEntryV1Schema.parse(JSON.parse(payload));
    const refreshed = await preparePrivateAsrReentry(receipt, { catId, threadId }, read, opportunities, now);
    if (refreshed.kind !== 'prepared' || !isDeepStrictEqual(stored, {
      ...refreshed.scene,
      opportunity: { ...refreshed.scene.opportunity, eligibleAt: stored.opportunity.eligibleAt },
    })) return [];
    return [{ scene: stored, source: original }];
  }))).flat();
}
