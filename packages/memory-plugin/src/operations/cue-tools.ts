import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import {
  catOwnedSeedDrillPayloadSchema,
  cueHandleIssuer,
  cueToolDispatchSchema,
  cueToolHandleVerificationSchema,
  cueToolReadResultSchema,
  type MemoryCueToolSourcePort,
  type RecallScopeV1,
} from '@clowder-ai/plugin-memory-contract/cue';
import type { PluginActionContext, PluginMessagingHost, PluginThreadHost } from '@clowder-ai/plugin-sdk';
import type { MemoryHostPorts } from '../host-port.js';
import { type MemoryCueDrillCoordinate, createProcessMemoryCueDrillSecret, MemoryCueDrillHandleService } from '../cue/MemoryCueDrillHandleService.js';
import { MemoryCueEpisodeStore, MemoryCueInvalidatedError, MemoryCuePresentationRequiredError,
  type MemoryCueInvalidationReason, memoryCueConsumptionIdempotencyKey } from '../cue/MemoryCueEpisodeStore.js';
import { readMemoryCueCurrentSource, resolveMemoryCueOutcomeSettlement, type MemoryCueCurrentSourceResolution } from '../cue/MemoryCueOutcomeSettlement.js';
import type { MemoryCueSourceReader } from '../cue/MemoryCueSourceReader.js';
import { explicitApprovedTasteDrillPayloadSchema, EXPLICIT_APPROVED_TASTE_SOURCE_ANCHOR_PREFIX } from '../cue/ExplicitApprovedTasteTriggerCatalog.js';
import { TASTE_TASK_BUNDLE_SOURCE_ANCHOR_PREFIX } from '../cue/TasteTaskBundleCatalog.js';
import { createTasteTurnPresentation } from '../cue/taste-turn-presentation.js';
import { OwnerPreparationSources } from '../cue/preparation/OwnerPreparationSources.js';
import { PreparationMessageSources } from '../cue/preparation/PreparationMessageSources.js';
import { createPublishedPreparationMessageSources } from '../cue/preparation/PublishedPreparationMessageSources.js';
import { WorkPreparationOpportunityStore } from '../cue/preparation/WorkPreparationOpportunityStore.js';
import { WorkPreparationService } from '../cue/preparation/WorkPreparationService.js';
import { installWorkPreparationSchema } from '../cue/preparation/preparation-schema.js';
import { readIndexedProjectCue } from '../cue/sources/canonical-project-document.js';
import { ContextProjectCueSource } from '../cue/sources/ContextProjectCueSource.js';
import { CanonicalTasteMemoryCueSource } from '../cue/sources/TasteMemoryCueSource.js';
import { PublishedDocumentSource } from '../indexer/PublishedDocumentSource.js';
import { createOwnedLibraryCatalog } from '../library/owned-library-catalog.js';
import type { MatterMemoryService } from '../matters/MatterMemoryService.js';
import type { openMemoryStorage } from '../open-memory-storage.js';
import { PROFILE_OPENING_PRIMER_PREFIX, type readRelationshipOpeningCue } from '../profile/profile-relationship-opening.js';
import { TasteMemoryLifecycleStore } from '../taste/TasteMemoryLifecycleStore.js';
import { FileTasteRepository } from '../taste/TasteRepository.js';
import { createCuePreparationContext, type CuePreparationContext } from './cue-preparation-context.js';
import { isThreadOverviewCue, type createThreadOverviewCueRead } from './thread-overview.js';

type PersonCueSource = ReturnType<typeof import('./people-entity-cue-source.js').createPersonEntityCueSource>;
type OverviewCueRead = ReturnType<typeof createThreadOverviewCueRead>;

type Storage = Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'runWrite'>;
const failure = <Status extends 400 | 404 | 409 | 410 | 503>(status: Status, error: string) => ({ status, error });
const action = new AsyncLocalStorage<{ caller?: PluginActionContext; signal: AbortSignal }>();

async function assertSdkCueCurrent() {
  const context = action.getStore();
  if (!context?.caller) throw new Error('Cue invocation is no longer current');
  context.signal.throwIfAborted();
  await context.caller.assertCurrent();
  context.signal.throwIfAborted();
}

export async function createCueTools(
  storage: Storage,
  ports: Pick<MemoryHostPorts, 'memoryData' | 'memoryEmbedding' | 'memoryCueTools'> & {
    memorySource: Pick<MemoryHostPorts['memorySource'],
      'caller' | 'assertCurrent' | 'currentWorkPreparationScope' | 'hasAuthoredHtmlWidget' |
      'admitMessageSearch' | 'projectMessageSearchCandidates' | 'readMessageNavigationSource'>;
    threads?: Pick<PluginThreadHost, 'get' | 'list' | 'history' | 'scopedTimeline' | 'activeInvocation'>;
    messaging?: Pick<PluginMessagingHost, 'get' | 'readPublished'>;
  },
  matter: Pick<MatterMemoryService, 'discoverySource' | 'readReceipt'>,
  { useSdkPreparation = false, readProfileCue, personCue, readOverviewCue }: {
    useSdkPreparation?: boolean;
    personCue?: PersonCueSource;
    readOverviewCue?: OverviewCueRead;
    readProfileCue?: (coordinate: MemoryCueDrillCoordinate) => ReturnType<typeof readRelationshipOpeningCue>;
  } = {},
) {
  const { memorySource: source, memoryData, memoryEmbedding: embedding, memoryCueTools: native } = ports;
  const { currentWorkPreparationScope, admitMessageSearch, projectMessageSearchCandidates,
    readMessageNavigationSource, hasAuthoredHtmlWidget } = source;
  const config = memoryData.projectIndex;
  const tasteLifecycle = new TasteMemoryLifecycleStore(storage.db);
  const hasTasteRoot = Boolean(memoryData.tasteProjectRoot || memoryData.tasteLocalRoot || memoryData.tastePrivateRoot);
  const taste = hasTasteRoot && memoryData.tasteOwnerUserId
    ? new CanonicalTasteMemoryCueSource(
        new FileTasteRepository(memoryData.tasteProjectRoot, memoryData.tastePrivateRoot, memoryData.tasteLocalRoot),
        memoryData.tasteOwnerUserId,
        tasteLifecycle,
      )
    : undefined;
  const published = config?.publishedRoot ? new PublishedDocumentSource(config.publishedRoot, {
    exclude: config.excludes, lifecycle: tasteLifecycle, ownerUserId: config.ownerUserId, localTasteRoot: memoryData.tasteLocalRoot,
  }) : undefined;
  const options = {
    currentWorkPreparationScope, hasAuthoredHtmlWidget, native, taste,
    ...(config ? { readProjectCue: (input: Parameters<typeof readIndexedProjectCue>[2]) =>
      readIndexedProjectCue(storage.db, config.docsRoot, input, published) } : {}),
  };
  const readMatterDrill: NonNullable<ConstructorParameters<typeof OwnerPreparationSources>[0]['readMatterDrill']> = async (scope, catId, details) => {
    const read = await matter.readReceipt(scope.ownerUserId, catId, details, true);
    return read.status === 'current' ? { status: 'ok', payload: read.page } : {
      status: 'not_available',
      invalidationReason: read.status === 'changed' ? 'source_corrected' : 'scope_revoked',
    };
  };
  if (useSdkPreparation) {
    const { threads, messaging } = ports;
    if (!config?.homeProjectPath || !memoryData.tasteProjectRoot || !taste ||
        !threads?.activeInvocation || !threads.scopedTimeline || !threads.history || !messaging?.readPublished)
      return taste || readProfileCue || personCue || readOverviewCue
        ? createPreparedCueTools(storage, source, { taste, readProfileCue, personCue, readOverviewCue, readProjectCue: options.readProjectCue })
        : undefined;
    const messages = createPublishedPreparationMessageSources(
      storage.db, threads, messaging, assertSdkCueCurrent, embedding, memoryData.tasteProjectRoot,
    );
    const catalog = createOwnedLibraryCatalog({ db: storage.db, data: memoryData }, { projectDisplayName: config.displayName ?? 'Project' });
    if (!messages || !catalog) return undefined;
    const project = new ContextProjectCueSource({
      db: storage.db, dataDir: memoryData.dataDir, catalog,
      homeProjectPath: config.homeProjectPath, homeDocsRoot: config.docsRoot,
      async currentProjectPath(scope) {
        const thread = await threads.get(scope.threadId);
        return thread?.createdBy === scope.ownerUserId ? thread.projectRef : undefined;
      },
      assertCurrent: assertSdkCueCurrent,
      embedding, published,
    });
    return createPreparedCueTools(storage, undefined, {
      preparationContext: createCuePreparationContext({ ownerUserId: config.ownerUserId, threads, messaging }),
      sources: new OwnerPreparationSources({ project, messages, taste, matters: matter, readMatterDrill }),
      taste, readProfileCue, personCue, readOverviewCue, readProjectCue: options.readProjectCue,
    });
  }
  if (!config?.homeProjectPath || !memoryData.tasteProjectRoot || !taste || !currentWorkPreparationScope ||
    !admitMessageSearch || !projectMessageSearchCandidates || !readMessageNavigationSource || !hasAuthoredHtmlWidget)
    return native || taste ? createPreparedCueTools(storage, source, options) : undefined;
  const { assertCurrent } = source;
  const readPreparationProjectGeneration = native?.readPreparationProjectGeneration?.bind(native);
  const project = new ContextProjectCueSource({
    db: storage.db, dataDir: memoryData.dataDir,
    homeProjectPath: config.homeProjectPath, homeDocsRoot: config.docsRoot,
    async currentProjectPath() { return (await currentWorkPreparationScope())?.projectPath; },
    assertCurrent, embedding,
    ...(readPreparationProjectGeneration ? {
      readGeneration: (collectionId: string) => readPreparationProjectGeneration({ collectionId }),
    } : {}),
    published,
  });
  const messages = new PreparationMessageSources(storage.db,
    { admitMessageSearch, projectMessageSearchCandidates, readMessageNavigationSource, assertCurrent },
    embedding, memoryData.tasteProjectRoot);
  const sources = new OwnerPreparationSources({
    project, messages, taste, matters: matter, readMatterDrill,
  });
  return createPreparedCueTools(storage, source, { ...options, sources });
}

export async function createPreparedCueTools(
  storage: Storage,
  source: Pick<MemoryHostPorts['memorySource'], 'assertCurrent' | 'caller'> | undefined,
  deps: Pick<MemoryHostPorts['memorySource'], 'currentWorkPreparationScope' | 'hasAuthoredHtmlWidget'>
    & {
      sources?: ConstructorParameters<typeof WorkPreparationService>[0]['sources'];
      preparationContext?: CuePreparationContext;
      taste?: CanonicalTasteMemoryCueSource;
      readProjectCue?: (input: Parameters<typeof readIndexedProjectCue>[2]) => ReturnType<typeof readIndexedProjectCue>;
      personCue?: PersonCueSource;
      readOverviewCue?: OverviewCueRead;
      readProfileCue?: (coordinate: MemoryCueDrillCoordinate) => ReturnType<typeof readRelationshipOpeningCue>;
      native?: MemoryCueToolSourcePort;
      now?: () => number;
    },
) {
  await storage.runWrite(() => storage.db.transaction(() => installWorkPreparationSchema(storage.db)).immediate());
  const now = deps.now ?? Date.now;
  const episodes = new MemoryCueEpisodeStore(storage.db);
  const opportunities = new WorkPreparationOpportunityStore(storage.db);
  const { native, preparationContext } = deps;
  const handles = new MemoryCueDrillHandleService(createProcessMemoryCueDrillSecret(), {
    findPresentedCoordinate: episodes.findPresentedCoordinate.bind(episodes),
    findPreparedCoordinate: opportunities.findPreparedCoordinate.bind(opportunities),
  });
  const tastePresentation = deps.taste && createTasteTurnPresentation({
    taste: deps.taste, handles, episodes, runWrite: storage.runWrite, now,
  });
  function verify(handle: string, scope: RecallScopeV1, at: number, catId?: string, preparedRead = false) {
    const issuer = cueHandleIssuer(handle);
    if (issuer === 'host' && native)
      return cueToolHandleVerificationSchema.parse(native.verifyCueHandle({ handle, kind: 'presented' }));
    if (issuer !== 'plugin') return { ok: false as const, reason: 'invalid_handle' as const };
    const local = handles.verify(handle, scope, at, catId);
    return !local.ok && local.reason === 'presentation_required' && preparedRead
      ? handles.verifyPreparationRead(handle, scope, at, catId) : local;
  }
  async function assertCurrent() {
    const context = action.getStore();
    context?.signal.throwIfAborted();
    if (preparationContext || ((deps.readProfileCue || deps.personCue || deps.readOverviewCue) && context?.caller)) return assertSdkCueCurrent();
    if (source) await source.assertCurrent();
    else throw new Error('Cue invocation is no longer current');
    context?.signal.throwIfAborted();
  }
  const write = <T>(operation: () => T) => storage.runWrite(async () => {
    await assertCurrent();
    return operation();
  });
  const authority: ConstructorParameters<typeof WorkPreparationService>[0]['authority'] = {
    async bind(lifetime) {
      if (preparationContext) {
        const invocation = action.getStore();
        const caller = invocation?.caller;
        const signal = invocation ? AbortSignal.any([lifetime.signal, invocation.signal]) : lifetime.signal;
        const current = await preparationContext.current(caller, { ...lifetime, signal });
        return current && caller ? { ...current, consumerCatId: caller.catId,
          scope: { ownerUserId: caller.userId, threadId: caller.threadId, invocationId: caller.invocationId } } : null;
      }
      if (!source) return null;
      const { signal } = lifetime;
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
    if (coordinate.opportunityId.startsWith('preparation-'))
      return readMemoryCueCurrentSource(sourceReader, coordinate, catId, window);
    if (coordinate.family === 'person_memory' && deps.personCue)
      return deps.personCue.read(coordinate.scope.ownerUserId, coordinate.anchor, coordinate.revision)
        .catch(() => ({ status: 'source_read_failed' as const }));
    if (coordinate.family === 'profile' && coordinate.anchor.startsWith(PROFILE_OPENING_PRIMER_PREFIX) && deps.readProfileCue)
      return deps.readProfileCue(coordinate).catch(() => ({ status: 'source_read_failed' as const }));
    if (deps.readOverviewCue && isThreadOverviewCue(coordinate))
      return deps.readOverviewCue(coordinate, action.getStore()?.signal ?? AbortSignal.timeout(2_000))
        .catch(() => ({ status: 'source_read_failed' as const }));
    if (coordinate.family === 'taste' && deps.taste) {
      return deps.taste.read({
        ownerUserId: coordinate.scope.ownerUserId, anchor: coordinate.anchor, expectedRevision: coordinate.revision,
      }).catch(() => ({ status: 'source_read_failed' as const }));
    }
    if (coordinate.family === 'evidence' && deps.readProjectCue && /^(?:F\d{3,}|ADR-\d{3})$/.test(coordinate.anchor)) {
      return deps.readProjectCue({ anchor: coordinate.anchor, revision: coordinate.revision, window })
        .catch(() => ({ status: 'source_read_failed' as const }));
    }
    if (!native) return { status: 'not_available', invalidationReason: 'scope_revoked' };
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
    preparationReady: Boolean(preparation),
    tastePresentation,
    entityCue: deps.personCue && { people: deps.personCue, handles, episodes },
    profileOpeningHandles: deps.readProfileCue ? handles : undefined,
    overviewHandles: deps.readOverviewCue ? { handles, episodes } : undefined,
    async dispatch(value: unknown, parentSignal?: AbortSignal, caller?: PluginActionContext) {
      const signal = AbortSignal.any([AbortSignal.timeout(2_000), ...(parentSignal ? [parentSignal] : []),
        ...(caller?.signal && caller.signal !== parentSignal ? [caller.signal] : [])]);
      return action.run({ caller, signal }, async () => {
        const request = cueToolDispatchSchema.parse(value);
        const prepareUnavailable = { status: 'not_available' as const, delivery: 'unknown' as const, pointers: [] as [] };
        if (preparationContext && !caller)
          return request.operation === 'cue.prepare' ? prepareUnavailable : failure(404, 'not_available');
        const receivedAt = preparationContext ? now() : native?.requestReceivedAt() ?? now();
        const identity = (preparationContext || deps.readProfileCue || deps.personCue || deps.readOverviewCue) && caller
          ? { userId: caller.userId, viewer: caller.catId === 'user' ? { type: 'user' as const } : { type: 'cat' as const, catId: caller.catId },
              threadId: caller.threadId, invocationId: caller.invocationId }
          : await source?.caller();
        if (!identity) return request.operation === 'cue.prepare' ? prepareUnavailable : failure(404, 'not_available');
        const { userId, viewer, threadId, invocationId } = identity;
        if (request.operation === 'cue.prepare') {
          if (viewer.type !== 'cat' || !preparation) return prepareUnavailable;
          return preparation.prepare({ ...request.input, auth: { threadId, invocationId }, receivedAt, signal });
        }
        if (viewer.type !== 'cat') return failure(404, 'not_available');
        await assertCurrent();
        const workPreparationScope = !preparationContext && !native ? await deps.currentWorkPreparationScope?.() : undefined;
        signal.throwIfAborted();
        const { catId } = viewer;
        const scope = { ownerUserId: userId, threadId, invocationId };
        const { handle, requestId } = request.input;
        const verifyCallerHandle: typeof handles.verify = (...args) => {
          const hasWorkScope = Boolean(native || workPreparationScope);
          const result = verify(...args, (hasWorkScope || Boolean(preparationContext)) && request.operation === 'cue.drill');
          if (deps.personCue && 'coordinate' in result && result.coordinate.family === 'person_memory' &&
              result.coordinate.resolverFamily === 'person_entity' && result.coordinate.anchor.startsWith('person-memory:'))
            return result;
          if (deps.readOverviewCue && 'coordinate' in result && isThreadOverviewCue(result.coordinate)) return result;
          if (hasWorkScope || (!result.ok && result.reason === 'presentation_required')) return result;
          if (preparationContext && 'coordinate' in result && result.coordinate.opportunityId.startsWith('preparation-')) return result;
          if (deps.readProfileCue && 'coordinate' in result && result.coordinate.family === 'profile' &&
              result.coordinate.anchor.startsWith(PROFILE_OPENING_PRIMER_PREFIX)) return result;
          if (tastePresentation && 'coordinate' in result && result.coordinate.family === 'taste' &&
              !result.coordinate.opportunityId.startsWith('preparation-') &&
              result.coordinate.anchor.startsWith(EXPLICIT_APPROVED_TASTE_SOURCE_ANCHOR_PREFIX)) return result;
          return { ok: false, reason: 'scope_mismatch' };
        };
        const currentSource = async (coordinate: MemoryCueDrillCoordinate, window?: Parameters<typeof readMemoryCueCurrentSource>[3]) => {
          const current = await readSource(coordinate, catId, window);
          signal.throwIfAborted();
          if (current.status === 'source_read_failed') return { ...failure(503, 'source_read_failed'), retryable: true };
          if (current.status === 'not_available') return unavailable(coordinate, receivedAt, current.invalidationReason);
          return current;
        };

        if (request.operation === 'cue.drill') {
          const { window, expectedRevision } = request.input;
          const verified = verifyCallerHandle(handle, scope, receivedAt, catId);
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
          handles: { verify: verifyCallerHandle }, episodeStore: episodes, readCurrentSource: readSource,
          handle, scope, catId, outcome, requestId, now: receivedAt,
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
          if (explicitTaste) {
            if (!explicitApprovedTasteDrillPayloadSchema.safeParse(source.payload).success)
              return failure(409, 'application_evidence_required');
            const authored = preparationContext
              ? await preparationContext.hasHtmlOutput(caller, { signal })
              : deps.hasAuthoredHtmlWidget
                ? await deps.hasAuthoredHtmlWidget()
                : !coordinate.opportunityId.startsWith('preparation-') &&
                await native?.hasCueApplicationEvidence({ coordinate, evidence: { kind: 'html_widget' } });
            if (!authored) return failure(409, 'application_evidence_required');
          }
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
      });
    },
  };
}
