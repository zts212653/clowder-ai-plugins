import { createHash } from 'node:crypto';
import {
  catOwnedSeedDrillPayloadSchema,
  cueToolDispatchSchema,
  cueToolHandleVerificationSchema,
  cueToolReadResultSchema,
  type MemoryCueToolSourcePort,
} from '@clowder-ai/plugin-memory-contract/cue';
import type { MemoryHostPorts } from '../host-port.js';
import { type MemoryCueDrillCoordinate, createProcessMemoryCueDrillSecret, MemoryCueDrillHandleService } from '../cue/MemoryCueDrillHandleService.js';
import { MemoryCueEpisodeStore, MemoryCueInvalidatedError, MemoryCuePresentationRequiredError,
  type MemoryCueInvalidationReason, memoryCueConsumptionIdempotencyKey } from '../cue/MemoryCueEpisodeStore.js';
import { readMemoryCueCurrentSource, resolveMemoryCueOutcomeSettlement, type MemoryCueCurrentSourceResolution } from '../cue/MemoryCueOutcomeSettlement.js';
import type { MemoryCueSourceReader } from '../cue/MemoryCueSourceReader.js';
import { explicitApprovedTasteDrillPayloadSchema, EXPLICIT_APPROVED_TASTE_SOURCE_ANCHOR_PREFIX } from '../cue/ExplicitApprovedTasteTriggerCatalog.js';
import { TASTE_TASK_BUNDLE_SOURCE_ANCHOR_PREFIX } from '../cue/TasteTaskBundleCatalog.js';
import { OwnerPreparationSources } from '../cue/preparation/OwnerPreparationSources.js';
import { PreparationMessageSources } from '../cue/preparation/PreparationMessageSources.js';
import { WorkPreparationOpportunityStore } from '../cue/preparation/WorkPreparationOpportunityStore.js';
import { WorkPreparationService } from '../cue/preparation/WorkPreparationService.js';
import { installWorkPreparationSchema } from '../cue/preparation/preparation-schema.js';
import { ContextProjectCueSource } from '../cue/sources/ContextProjectCueSource.js';
import { CanonicalTasteMemoryCueSource } from '../cue/sources/TasteMemoryCueSource.js';
import { PublishedDocumentSource } from '../indexer/PublishedDocumentSource.js';
import type { MatterMemoryService } from '../matters/MatterMemoryService.js';
import type { openMemoryStorage } from '../open-memory-storage.js';
import { TasteMemoryLifecycleStore } from '../taste/TasteMemoryLifecycleStore.js';
import { FileTasteRepository } from '../taste/TasteRepository.js';

type Storage = Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'runWrite'>;
const failure = <Status extends 400 | 404 | 409 | 410 | 503>(status: Status, error: string) => ({ status, error });

export async function createCueTools(storage: Storage, ports: MemoryHostPorts, matter: MatterMemoryService) {
  const { memorySource: source, memoryData, memoryEmbedding: embedding, memoryCueTools: native } = ports;
  const { currentWorkPreparationScope, admitMessageSearch, projectMessageSearchCandidates,
    readMessageNavigationSource, hasAuthoredHtmlWidget } = source;
  const config = memoryData.projectIndex;
  if (!config?.homeProjectPath || !memoryData.tasteProjectRoot || !memoryData.tasteOwnerUserId || !currentWorkPreparationScope ||
    !admitMessageSearch || !projectMessageSearchCandidates || !readMessageNavigationSource || !hasAuthoredHtmlWidget)
    return native ? createPreparedCueTools(storage, source, { native }) : undefined;
  const { assertCurrent, lookupMessageSearchDecisions } = source;
  const readPreparationProjectGeneration = native?.readPreparationProjectGeneration?.bind(native);
  const tasteLifecycle = new TasteMemoryLifecycleStore(storage.db);
  const repository = new FileTasteRepository(memoryData.tasteProjectRoot);
  const taste = new CanonicalTasteMemoryCueSource(repository, memoryData.tasteOwnerUserId, tasteLifecycle);
  const project = new ContextProjectCueSource({
    db: storage.db, dataDir: memoryData.dataDir,
    homeProjectPath: config.homeProjectPath, homeDocsRoot: config.docsRoot,
    async currentProjectPath() { return (await currentWorkPreparationScope())?.projectPath; },
    assertCurrent, embedding,
    ...(readPreparationProjectGeneration ? {
      readGeneration: (collectionId: string) => readPreparationProjectGeneration({ collectionId }),
    } : {}),
    published: config.publishedRoot ? new PublishedDocumentSource(config.publishedRoot, {
      exclude: config.excludes, lifecycle: tasteLifecycle, ownerUserId: config.ownerUserId,
    }) : undefined,
  });
  const messages = new PreparationMessageSources(storage.db,
    { admitMessageSearch, projectMessageSearchCandidates, readMessageNavigationSource, assertCurrent, lookupMessageSearchDecisions },
    embedding);
  const sources = new OwnerPreparationSources({
    project, messages, taste, matters: matter,
    async readMatterDrill(scope, catId, details) {
      const read = await matter.readReceipt(scope.ownerUserId, catId, details, true);
      return read.status === 'current' ? { status: 'ok', payload: read.page } : {
        status: 'not_available',
        invalidationReason: read.status === 'changed' ? 'source_corrected' : 'scope_revoked',
      };
    },
  });
  return createPreparedCueTools(storage, source, { currentWorkPreparationScope, hasAuthoredHtmlWidget, sources, native });
}

export async function createPreparedCueTools(
  storage: Storage,
  source: Pick<MemoryHostPorts['memorySource'], 'assertCurrent' | 'caller'>,
  deps: Pick<MemoryHostPorts['memorySource'], 'currentWorkPreparationScope' | 'hasAuthoredHtmlWidget'>
    & {
      sources?: ConstructorParameters<typeof WorkPreparationService>[0]['sources'];
      native?: MemoryCueToolSourcePort;
      now?: () => number;
    },
) {
  await storage.runWrite(() => storage.db.transaction(() => installWorkPreparationSchema(storage.db)).immediate());
  const now = deps.now ?? Date.now;
  const episodes = new MemoryCueEpisodeStore(storage.db);
  const opportunities = new WorkPreparationOpportunityStore(storage.db);
  const { native } = deps;
  const handles: Pick<MemoryCueDrillHandleService, 'verify' | 'verifyPreparationRead'> &
    { issue(coordinate: MemoryCueDrillCoordinate): string } = native
    ? {
        issue: (coordinate) => native.issuePreparedHandle(coordinate),
        verify: (handle) => cueToolHandleVerificationSchema.parse(native.verifyCueHandle({ handle, kind: 'presented' })),
        verifyPreparationRead: (handle) => cueToolHandleVerificationSchema.parse(native.verifyCueHandle({ handle, kind: 'prepared' })),
      }
    : new MemoryCueDrillHandleService(createProcessMemoryCueDrillSecret(), {
        findPresentedCoordinate: episodes.findPresentedCoordinate.bind(episodes),
        findPreparedCoordinate: opportunities.findPreparedCoordinate.bind(opportunities),
      });
  const write = <T>(operation: () => T) => storage.runWrite(async () => {
    await source.assertCurrent();
    return operation();
  });
  const authority: ConstructorParameters<typeof WorkPreparationService>[0]['authority'] = {
    async bind({ signal }) {
      const { userId, viewer, threadId, invocationId, triggerMessageId } = await source.caller();
      if (viewer.type !== 'cat' || !triggerMessageId) return null;
      const current = await deps.currentWorkPreparationScope?.();
      signal.throwIfAborted();
      if (!current?.projectPath || current.sourceMessageId !== triggerMessageId) return null;
      return { ...current, projectPath: current.projectPath, consumerCatId: viewer.catId,
        scope: { ownerUserId: userId, threadId, invocationId } };
    },
    async validate(record, lifetime) {
      const current = await this.bind(lifetime ?? { signal: AbortSignal.timeout(1500), deadlineAt: Date.now() + 1500 });
      return current?.contextEpoch === record.contextEpoch && current.projectPath === record.projectPath &&
        current.sourceMessageId === record.sourceMessageId && current.consumerCatId === record.consumerCatId &&
        current.scope.ownerUserId === record.scope.ownerUserId && current.scope.threadId === record.scope.threadId &&
        current.scope.invocationId === record.scope.invocationId;
    },
  };
  const preparation = deps.sources && new WorkPreparationService({
    authority, store: opportunities, write, handles, sources: deps.sources,
    episodes: {
      getByEventId: episodes.getByEventId.bind(episodes),
      appendIsolated: (event) => write(() => episodes.append(event)),
      appendPreparationReadIsolated: (event) => write(() => episodes.appendPreparationRead(event)),
    },
  });
  const sourceReader: MemoryCueSourceReader = {
    read: (request) => preparation?.read(request) ?? Promise.resolve({ status: 'not_available', invalidationReason: 'scope_revoked' }),
  };

  function eventBase(coordinate: MemoryCueDrillCoordinate, occurredAt: number) {
    return {
      cueId: coordinate.cueId,
      opportunityId: coordinate.opportunityId,
      scope: coordinate.scope,
      consumerCatId: coordinate.consumerCatId,
      resolverFamily: coordinate.resolverFamily,
      sourceAnchor: coordinate.anchor,
      sourceRevision: coordinate.revision,
      catalogVersion: coordinate.catalogVersion,
      resolverVersion: coordinate.resolverVersion,
      occurredAt,
    };
  }

  function consume(coordinate: MemoryCueDrillCoordinate, outcome: 'drilled' | 'applied' | 'dismissed', requestId: string, at: number) {
    const key = memoryCueConsumptionIdempotencyKey(coordinate.cueId, outcome, requestId);
    return write(() => episodes.append({
      ...eventBase(coordinate, at), eventId: key, idempotencyKey: key, axis: 'consumption', consumptionOutcome: outcome,
    }));
  }

  async function unavailable(coordinate: MemoryCueDrillCoordinate, at: number, reason?: MemoryCueInvalidationReason) {
    if (reason) {
      if (coordinate.opportunityId.startsWith('preparation-')) await preparation?.recordInvalidation(coordinate, reason, at);
      else {
        const digest = createHash('sha256').update(['invalidation', coordinate.cueId, reason].join('\0')).digest('hex').slice(0, 40);
        const key = `memory-cue-invalidation-${digest}`;
        await write(() => episodes.append({
          ...eventBase(coordinate, at), eventId: key, idempotencyKey: key, axis: 'invalidation', invalidationReason: reason,
        }));
      }
    }
    return failure(reason === 'expired' ? 410 : 404, reason === 'expired' ? 'expired' : 'not_available');
  }

  async function readSource(
    coordinate: MemoryCueDrillCoordinate,
    catId: string,
    window?: Parameters<typeof readMemoryCueCurrentSource>[3],
  ): Promise<MemoryCueCurrentSourceResolution> {
    if (!native || coordinate.opportunityId.startsWith('preparation-'))
      return readMemoryCueCurrentSource(sourceReader, coordinate, catId, window);
    const source = await native.readCueSource({ coordinate, ...(window ? { window } : {}) }).then(cueToolReadResultSchema.parse)
      .catch(() => ({ status: 'source_read_failed' as const }));
    return source.status === 'ok' ? { status: 'ok', payload: source.payload } : source;
  }
  function ledgerError(error: unknown) {
    if (error instanceof MemoryCuePresentationRequiredError) return failure(409, 'presentation_required');
    if (error instanceof MemoryCueInvalidatedError) return failure(409, 'cue_invalidated');
    throw error;
  }

  return {
    async dispatch(value: unknown, signal = AbortSignal.timeout(2_000)) {
      const request = cueToolDispatchSchema.parse(value);
      const receivedAt = native?.requestReceivedAt() ?? now();
      const { userId, viewer, threadId, invocationId } = await source.caller();
      const denied = (request.operation === 'cue.prepare' || !native) && !await deps.currentWorkPreparationScope?.();
      if (request.operation === 'cue.prepare') {
        if (viewer.type !== 'cat' || denied || !preparation) return { status: 'not_available' as const, delivery: 'unknown' as const, pointers: [] };
        return preparation.prepare({ ...request.input, auth: { threadId, invocationId }, receivedAt, signal });
      }
      if (viewer.type !== 'cat' || denied) return failure(404, 'not_available');
      await source.assertCurrent();
      signal.throwIfAborted();
      const { catId } = viewer;
      const scope = { ownerUserId: userId, threadId, invocationId };
      const { handle, requestId } = request.input;
      const currentSource = async (coordinate: MemoryCueDrillCoordinate, window?: Parameters<typeof readMemoryCueCurrentSource>[3]) => {
        const current = await readSource(coordinate, catId, window);
        signal.throwIfAborted();
        if (current.status === 'source_read_failed') return { ...failure(503, 'source_read_failed'), retryable: true };
        if (current.status === 'not_available') return unavailable(coordinate, receivedAt, current.invalidationReason);
        return current;
      };

      if (request.operation === 'cue.drill') {
        const { window, expectedRevision } = request.input;
        let verified = handles.verify(handle, scope, receivedAt, catId);
        if (!verified.ok && verified.reason === 'presentation_required')
          verified = handles.verifyPreparationRead(handle, scope, receivedAt, catId);
        if (!verified.ok) {
          if (verified.reason === 'expired') return unavailable(verified.coordinate, receivedAt, 'expired');
          return verified.reason === 'presentation_required' ? failure(409, 'presentation_required') : failure(404, 'not_available');
        }
        const { coordinate } = verified;
        if (expectedRevision !== undefined && expectedRevision !== coordinate.revision)
          return { ...failure(409, 'source_revision_changed'), retryable: false };
        if (window && (coordinate.family !== 'evidence' || !/^(?:project-collection:|F\d{3,}$|ADR-\d{3}$)/.test(coordinate.anchor))) return {
          ...failure(400, 'window_not_supported'),
          details: 'window requires a canonical project document cue; omit window for other sources.',
        };
        const current = await currentSource(coordinate, window);
        if (current.status !== 'ok') return current;
        try {
          if (coordinate.opportunityId.startsWith('preparation-')) {
            if (!preparation) return failure(409, 'preparation_read_not_available');
            await preparation.recordRead(coordinate, requestId, native ? receivedAt : now());
          } else await consume(coordinate, 'drilled', requestId, receivedAt);
        } catch (error) {
          if (error instanceof MemoryCuePresentationRequiredError || error instanceof MemoryCueInvalidatedError) return ledgerError(error);
          return { ...failure(503, 'read_commit_failed'), retryable: true };
        }
        return { status: 'ok' as const, payload: current.payload,
          source: { family: coordinate.family, revision: coordinate.revision } };
      }

      const { outcome } = request.input;
      const resolved = await resolveMemoryCueOutcomeSettlement({
        handles, episodeStore: episodes, readCurrentSource: readSource, handle, scope, catId, outcome, requestId, now: receivedAt,
      });
      if (resolved.status !== 'ready') {
        switch (resolved.status) {
          case 'presentation_required': return failure(409, 'presentation_required');
          case 'source_read_failed': return native ? failure(503, 'source_read_failed') : { ...failure(503, 'source_read_failed'), retryable: true };
          case 'expired': return unavailable(resolved.coordinate, receivedAt, 'expired');
          case 'not_available': return resolved.coordinate
            ? unavailable(resolved.coordinate, receivedAt, resolved.invalidationReason) : failure(404, 'not_available');
        }
      }
      const { coordinate } = resolved;
      if (coordinate.family === 'matter') return failure(409, 'matter_outcome_not_supported');
      const idempotencyKey = memoryCueConsumptionIdempotencyKey(coordinate.cueId, outcome, requestId);
      let current = resolved.currentSource;
      if (!current && (!native || coordinate.opportunityId.startsWith('preparation-'))) {
        const source = await currentSource(coordinate);
        if (source.status !== 'ok') return source;
        current = source;
      }
      const explicitTaste = coordinate.family === 'taste' && coordinate.anchor.startsWith(EXPLICIT_APPROVED_TASTE_SOURCE_ANCHOR_PREFIX);
      const taskBundle = coordinate.family === 'taste' && coordinate.anchor.startsWith(TASTE_TASK_BUNDLE_SOURCE_ANCHOR_PREFIX);
      const ownedSeed = coordinate.family === 'owned_seed';
      if (outcome === 'applied' && (explicitTaste || taskBundle || ownedSeed) && !episodes.hasExactConsumptionRequest({
        scope, cueId: coordinate.cueId, outcome, idempotencyKey, consumerCatId: coordinate.consumerCatId,
      })) {
        const source = current ?? await currentSource(coordinate);
        if (source.status !== 'ok') return source;
        if (!episodes.hasConsumptionOutcome(scope, coordinate.cueId, 'drilled', coordinate.consumerCatId))
          return failure(409, 'application_evidence_required');
        if (explicitTaste && (!explicitApprovedTasteDrillPayloadSchema.safeParse(source.payload).success ||
          !(native ? await native.hasCueApplicationEvidence({ coordinate, evidence: { kind: 'html_widget' } })
            : await deps.hasAuthoredHtmlWidget?.()))) return failure(409, 'application_evidence_required');
        if (ownedSeed) {
          const owned = catOwnedSeedDrillPayloadSchema.safeParse(source.payload);
          if (!owned.success || !await native?.hasCueApplicationEvidence({
            coordinate, evidence: { kind: 'owned_seed_intent', seedId: owned.data.seedId },
          })) return failure(409, 'application_evidence_required');
        }
      }
      signal.throwIfAborted();
      const event = await consume(coordinate, outcome, requestId, native ? receivedAt : now()).catch(ledgerError);
      if ('status' in event) return event;
      return {
        status: 'recorded' as const, outcome,
        outcomeRef: { ownerFeatureId: 'F287' as const, ownerStateRef: `memory-cue-consumption:${event.eventId}`, version: event.createdAt },
        ...(resolved.settlement ? { settlement: resolved.settlement } : {}),
      };
    },
  };
}
