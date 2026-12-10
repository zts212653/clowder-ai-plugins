import { createHash, randomUUID } from 'node:crypto';
import type {
  TurnInitPayload,
  TurnInitResult,
  TurnPresentationOffer,
  TurnProviderSettlePayload,
} from '@clowder-ai/plugin-contract';
import { RECALL_OPPORTUNITY_CATALOG_VERSION } from '@clowder-ai/plugin-memory-contract/cue';
import type {
  PluginActionContext,
  PluginMemberHost,
  PluginMessagingHost,
  PluginThreadHost,
} from '@clowder-ai/plugin-sdk';
import type { MemoryCueDrillCoordinate, MemoryCueDrillHandleService } from '../cue/MemoryCueDrillHandleService.js';
import { MemoryCueEpisodeStore } from '../cue/MemoryCueEpisodeStore.js';
import type { openMemoryStorage } from '../open-memory-storage.js';
import type { FileProfileRepository } from './FileProfileRepository.js';
import { CURRENT_RELATIONSHIP_PROFILE_URI } from './profile-contract.js';
import { readProfileOpeningReference } from './profile-opening-reference.js';

export const PROFILE_OPENING_PRIMER_PREFIX = 'profile:opening-primer:';
const cueTtlMs = 300_000;
const contextEntries = new Set<unknown>(['fresh', 'scope_first_seen', 'replaced', 'context_compacted']);
const empty: TurnInitResult = { fragments: [] };
type Scope = Pick<TurnInitPayload, 'ownerUserId' | 'catId' | 'threadId' | 'invocationId'>;
type Repository = Pick<FileProfileRepository, 'readPrimer'>;
type Members = Pick<PluginMemberHost, 'get'>;

function openingAnchor(relationshipKey: string, catId: string) {
  return PROFILE_OPENING_PRIMER_PREFIX + encodeURIComponent(relationshipKey) + ':' + encodeURIComponent(catId);
}

export async function readRelationshipOpeningCue(
  repository: Repository,
  members: Members,
  { consumerCatId, scope, anchor, revision }: MemoryCueDrillCoordinate,
) {
  if (!consumerCatId) return { status: 'not_available', invalidationReason: 'scope_revoked' } as const;
  const member = await members.get(consumerCatId);
  const relationshipKey = member?.relationshipKey;
  if (!relationshipKey || anchor !== openingAnchor(relationshipKey, consumerCatId))
    return { status: 'not_available', invalidationReason: 'scope_revoked' } as const;
  const primer = repository.readPrimer({ userId: scope.ownerUserId, catId: consumerCatId, relationshipKey });
  if (!primer) return { status: 'not_available', invalidationReason: 'source_forgotten' } as const;
  if (primer.revision !== revision) return { status: 'not_available', invalidationReason: 'source_corrected' } as const;
  return {
    status: 'ok',
    payload: {
      layer: 'primer',
      profileUri: CURRENT_RELATIONSHIP_PROFILE_URI,
      uri: CURRENT_RELATIONSHIP_PROFILE_URI,
      relationshipKey,
      consumerCatId,
      sourceRevision: primer.revision,
      content: primer.content,
      openingReference: readProfileOpeningReference(primer.content),
    },
  } as const;
}

interface PendingOpening {
  readonly scope: string;
  readonly sessionEpoch: number;
  readonly offer: TurnPresentationOffer;
  readonly coordinate: MemoryCueDrillCoordinate;
  readonly triggerRevision: string;
  readonly projectRef: string | undefined;
}

function scopeKey({ ownerUserId, threadId, catId, invocationId }: Scope) {
  return JSON.stringify([ownerUserId, threadId, catId, invocationId]);
}

function sameCaller(scope: Scope, caller: PluginActionContext | undefined): caller is PluginActionContext {
  return (
    caller?.userId === scope.ownerUserId &&
    caller.catId === scope.catId &&
    caller.threadId === scope.threadId &&
    caller.invocationId === scope.invocationId &&
    !caller.signal?.aborted
  );
}

export function createProfileRelationshipOpening(
  storage: Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'runWrite'>,
  repository: Repository,
  ownerUserId: string,
  source: { members: Members; threads: Pick<PluginThreadHost, 'get'>; messaging: Pick<PluginMessagingHost, 'get'> },
  handles: Pick<MemoryCueDrillHandleService, 'issue'>,
) {
  const episodes = new MemoryCueEpisodeStore(storage.db);
  const pending = new Map<string, PendingOpening>();
  let closed = false;
  function offered(input: TurnProviderSettlePayload, caller?: PluginActionContext) {
    const record = pending.get(input.attemptRef);
    return sameCaller(input, caller) && record?.scope === scopeKey(input) && record.sessionEpoch === input.sessionEpoch
      ? record
      : undefined;
  }
  return {
    async init(input: TurnInitPayload, caller: PluginActionContext): Promise<TurnInitResult> {
      const { catId, threadId, invocationId, triggerMessage, turnSignals, sessionEpoch, presentation } = input;
      const validation = turnSignals?.lifecycleValidation;
      if (
        closed ||
        input.ownerUserId !== ownerUserId ||
        !sameCaller(input, caller) ||
        triggerMessage.origin !== 'human' ||
        !contextEntries.has(turnSignals?.contextEntry) ||
        (!presentation && !validation)
      )
        return empty;
      const [thread, trigger, member] = await Promise.all([
        source.threads.get(threadId),
        source.messaging.get(triggerMessage.id),
        source.members.get(catId),
      ]);
      if (
        thread?.id !== threadId ||
        thread.createdBy !== ownerUserId ||
        trigger?.id !== triggerMessage.id ||
        trigger.threadId !== threadId ||
        trigger.userId !== ownerUserId ||
        trigger.catId !== null ||
        trigger.source ||
        trigger.from?.kind !== 'user' ||
        trigger.from.userId !== ownerUserId ||
        !member?.relationshipKey
      )
        return empty;
      await caller.assertCurrent();
      caller.signal?.throwIfAborted();
      if (closed) return empty;
      const relationshipKey = member.relationshipKey;
      const primer = repository.readPrimer({ userId: ownerUserId, catId, relationshipKey });
      if (!primer) return empty;
      const anchor = openingAnchor(relationshipKey, catId);
      const currentScope = scopeKey(input);
      const now = Date.now();
      if (validation) {
        const validRefs = new Set(
          [...pending.values()]
            .filter(
              (record) =>
                record.scope === currentScope &&
                record.sessionEpoch === sessionEpoch &&
                record.offer.expiresAt > now &&
                record.coordinate.anchor === anchor &&
                record.coordinate.revision === primer.revision &&
                record.triggerRevision === trigger.sourceRevision &&
                record.projectRef === thread.projectRef,
            )
            .map(({ offer }) => offer.opaqueRef),
        );
        return {
          fragments: validation.fragments.flatMap(({ id, opaqueRefs }) =>
            validRefs.has(id) && opaqueRefs.includes(id) ? [{ id, tier: 'context', text: '' }] : [],
          ),
        };
      }
      if (!presentation || input.presentationBudget.maxFragments <= 0) return empty;
      for (const [attempt, record] of pending) {
        if (record.offer.expiresAt <= now) pending.delete(attempt);
      }
      if (pending.size >= 512) return empty;
      const digest = createHash('sha256')
        .update(JSON.stringify([currentScope, sessionEpoch, trigger.id, primer.revision]))
        .digest('hex')
        .slice(0, 40);
      const cueId = 'profile-opening-' + digest;
      if (episodes.getByEventId(cueId)) return empty;
      const reference = readProfileOpeningReference(primer.content);
      if (!reference) return empty;
      const { revision } = primer;
      const scope = { ownerUserId, threadId, invocationId };
      const expiresAt = now + cueTtlMs;
      const coordinate: MemoryCueDrillCoordinate = {
        cueId,
        opportunityId: cueId,
        catalogVersion: RECALL_OPPORTUNITY_CATALOG_VERSION,
        resolverVersion: 2,
        resolverFamily: 'profile',
        family: 'profile',
        scope,
        anchor,
        revision,
        expiresAt,
        consumerCatId: catId,
      };
      const handle = handles.issue(coordinate);
      const pointer = [
        'Family: profile',
        'ReadRef: ' + JSON.stringify({ kind: 'cue', handle }),
        'Read: cat_cafe_read_memory({ref: ReadRef}); then cat_cafe_record_memory_cue_outcome(handle=ReadRef.handle, outcome=applied|dismissed). Reading never settles adoption.',
      ].join('\n');
      const clue = [
        '参考 · 截至 ' + reference.asOf,
        '以下是已选择的历史记录，不代表当前授权；能力判断只属于注明的模型。',
        ...reference.excerpts.flatMap((item) => [
          '- ' +
            (item.kind === 'relationship' ? '陪伴与关系' : '历史能力判断（具体模型：' + item.model + '）') +
            '：' +
            JSON.stringify(item.text),
          '  原消息：thread:' + item.source.threadId + '#' + item.source.messageId,
        ]),
        pointer,
      ].join('\n');
      const producerOwner = 'context_epoch';
      const entryVersion =
        'recall-catalog:' + RECALL_OPPORTUNITY_CATALOG_VERSION + ':fresh_context_sources:' + producerOwner;
      const policyRef = 'F332.ProfileOpeningReference';
      const subjectKey = 'memory-cue:profile:' + anchor + ':consumer:' + catId;
      const asOf = { kind: 'version', value: revision } as const;
      const invalidator = { owner: 'profile_repository', ref: anchor + '@' + revision };
      const epistemicCeiling = 'historical_clue';
      const offer: TurnPresentationOffer = {
        opaqueRef: randomUUID(),
        validFrom: now,
        expiresAt,
        revalidate: true,
        envelope: {
          candidate: {
            subjectKey,
            asOf,
            sourceTier: 'T2',
            requested: 'clue',
            epistemicCeiling,
            invalidator,
            historicalClueAdmission: { entryVersion, policyRef, sourceAnchor: anchor, sourceRevision: revision },
          },
          segments: { pointer, clue },
          admission: {
            opportunityId: coordinate.opportunityId,
            opportunityKind: 'recall',
            producerOwner,
            consumerScope: { kind: 'invocation', ...scope },
            entryVersion,
            subjectKey,
            asOf,
            sourceRefs: [anchor],
            eligibleSurfaces: ['dynamic_context', 'pointer'],
            presentationPolicyRef: policyRef,
            tokenBudget: 900,
            dedupeKey: cueId,
            expiresAt,
            epistemicCeiling,
            invalidators: [invalidator],
          },
        },
      };
      pending.set(presentation.attemptRef, {
        scope: currentScope,
        sessionEpoch,
        offer,
        coordinate,
        triggerRevision: trigger.sourceRevision,
        projectRef: thread.projectRef,
      });
      return { fragments: [], presentationPlan: { attemptRef: presentation.attemptRef, offers: [offer], omitted: [] } };
    },
    offeredRef(input: TurnProviderSettlePayload, caller?: PluginActionContext) {
      return offered(input, caller)?.offer.opaqueRef;
    },
    async settle(input: TurnProviderSettlePayload, caller: PluginActionContext) {
      const record = offered(input, caller);
      const { delivery } = input;
      if (
        !record ||
        !delivery ||
        !input.deliveredRefs.includes(record.offer.opaqueRef) ||
        delivery.occurredAt < record.offer.validFrom ||
        delivery.occurredAt >= record.offer.expiresAt
      )
        return { settledRefs: [] };
      return storage.runWrite(async () => {
        await caller.assertCurrent();
        caller.signal?.throwIfAborted();
        if (pending.get(input.attemptRef) !== record) return { settledRefs: [] };
        const { cueId, opportunityId, scope, anchor, revision, catalogVersion, resolverVersion } = record.coordinate;
        episodes.append({
          eventId: cueId,
          idempotencyKey: cueId,
          cueId,
          opportunityId,
          scope,
          consumerCatId: input.catId,
          resolverFamily: 'profile',
          sourceAnchor: anchor,
          sourceRevision: revision,
          catalogVersion,
          resolverVersion,
          axis: 'consumption',
          consumptionOutcome: 'presented',
          occurredAt: delivery.occurredAt,
        });
        pending.delete(input.attemptRef);
        return { settledRefs: [record.offer.opaqueRef] };
      });
    },
    ended(input: Scope, caller: PluginActionContext) {
      if (!sameCaller(input, caller)) return;
      const scope = scopeKey(input);
      for (const [attempt, record] of pending) {
        if (scope === record.scope) pending.delete(attempt);
      }
    },
    close() {
      closed = true;
      pending.clear();
    },
  };
}
