import { cueInvocationOperations } from '@clowder-ai/plugin-memory-contract/cue';
import type { SessionInitPayload, SessionInitResult } from '@clowder-ai/plugin-contract';
import { validateManifest } from '@clowder-ai/plugin-contract/manifest-validation';
import { knowledgeOperations, libraryPageDocumentOperations, libraryReadOperations } from '@clowder-ai/plugin-memory-contract/library';
import { distillationOperations, governanceOperations, reflectDispatchSchema } from '@clowder-ai/plugin-memory-contract/governance';
import { isAbsolute, join } from 'node:path';
import {
  MEMORY_PROTOCOL_MAJOR,
  MEMORY_REQUIRED_OPERATIONS,
  MEMORY_SEARCH_OPERATIONS,
  MEMORY_STORAGE_FORMAT,
  type MemoryDescriptor,
} from '@clowder-ai/plugin-memory-contract';
import { entityOutputSchemas } from '@clowder-ai/plugin-memory-contract/entity';
import { eventOutputSchemas } from '@clowder-ai/plugin-memory-contract/event';
import { INDEX_DOCUMENTS_COMMIT, INDEX_DOCUMENTS_MAINTAIN, INDEX_GLOBAL_REBUILD, INDEX_PROJECT_DOCUMENTS, INDEX_SUMMARY_COMMIT, INDEX_SUMMARY_MAINTAIN, INDEX_THREADS_RECALL, INDEX_THREADS_WRITE, INDEX_VECTORS_COMMIT, INDEX_VECTORS_PREPARE, INDEX_VECTORS_FINISH, INDEX_VECTORS_MAINTAIN, memoryProjectDocuments, memoryProjectIndexResponses } from '@clowder-ai/plugin-memory-contract/maintenance';
import { matterOutputSchemas } from '@clowder-ai/plugin-memory-contract/matter';
import {
  CAPSULE_APPROVAL_OPERATION,
  CORPUS_APPROVAL_OPERATION,
  PRIMER_APPROVAL_OPERATION,
  profileOutputSchemas,
} from '@clowder-ai/plugin-memory-contract/profile';
import { SEARCH_ANSWER_WRITE } from '@clowder-ai/plugin-memory-contract/search-answer';
import { tasteBrowseOutputSchemas, tasteViewOperations, tasteWriteOutputSchemas } from '@clowder-ai/plugin-memory-contract/taste';
import {
  type DefinedPlugin,
  definePluginModule,
  type ModulePluginHostShape,
  type PluginModuleEntrypoint,
} from '@clowder-ai/plugin-sdk';

import { EntityRegistryStore } from './entity/EntityRegistry.js';
import { createEntityNudgeHooks } from './entity-nudge/entity-nudge-hooks.js';
import { createAsrPersonMemoryPresentation } from './people/asr-person-memory-presentation.js';
import type { MemoryHostPorts } from './host-port.js';
import { dispatchMessageSearch } from './message-search/dispatch.js';
import { dispatchMessageNavigationSource } from './message-search/navigation-source.js';
import { createMemoryApprovalRead } from './operations/approval-read.js';
import { openMemoryStorage } from './open-memory-storage.js';
import { dispatchMemory } from './operations/dispatch.js';
import { createEntityProposalDispatch } from './operations/entity-proposal-decisions.js';
import { dispatchEntityProposalCapture } from './operations/entity-proposal-capture.js';
import { createEntityDispatch } from './operations/entity.js';
import { createCurationRuntime } from './operations/curation.js';
import { createDistillation, openKnowledgeProjection } from './operations/distillation.js';
import { createGlobalKnowledgeRebuild } from './operations/global-knowledge-rebuild.js';
import { dispatchCallbackEvidence } from './operations/callback-evidence.js';
import { createDiaryProjection } from './operations/diary.js';
import { dispatchEventCorrectionCapture } from './operations/event-correction-capture.js';
import { createEventCorrectionDispatcher } from './operations/event-correction-proposals.js';
import { dispatchEventOwnerAction } from './operations/event-owner-action.js';
import { createEventPageDispatcher } from './operations/event-page.js';
import { dispatchEvent } from './operations/event.js';
import { dispatchGovernance } from './operations/governance.js';
import { dispatchQueryReplay } from './operations/governance-query-replay.js';
import { ProjectDocumentIndex } from './indexer/ProjectDocumentIndex.js';
import { dispatchIndexDocuments, dispatchIndexMaintenance } from './operations/index-documents.js';
import { dispatchThreadIndexWrite, dispatchThreadRecall } from './operations/index-threads.js';
import { dispatchSummaryCommit, dispatchSummaryMaintenance } from './operations/index-summary.js';
import { dispatchIndexVectorsCommit } from './operations/index-vectors.js';
import { dispatchIndexStatus } from './operations/index-status.js';
import { createCueInvocation } from './operations/cue-invocation.js';
import { createMemoryPageDocuments } from './operations/library-page-documents.js';
import { createLibraryRead } from './operations/library-read.js';
import { createKnowledgeFeed } from './operations/knowledge-feed.js';
import { ThreadKvOperations } from './operations/kv.js';
import { createMatterService, dispatchMatter } from './operations/matter.js';
import { createCueTools } from './operations/cue-tools.js';
import { dispatchCueBatchRead, dispatchCueMatterRead, dispatchCueSourceSummary } from './operations/cue-read.js';
import { dispatchThreadOverview } from './operations/thread-overview.js';
import { dispatchCueRecallPage, dispatchCueRecallPageStats, dispatchCueRecallThreadEvents } from './operations/cue-recall-page.js';
import { createRecallCueSourceView } from './operations/recall-cue-source-view.js';
import { runDeferredPersonDaily } from './operations/people-deferred-daily.js';
import { dispatchPeopleDeferredDispose, dispatchPeopleOwnerDeferredAction } from './operations/people-deferred-actions.js';
import { dispatchPeopleAbstain, dispatchPeopleDefer } from './operations/people-deferred-capture.js';
import { dispatchPeopleDeferredList } from './operations/people-deferred-read.js';
import { dispatchPeoplePersonForget } from './operations/people-person-forget.js';
import { dispatchPeopleProposalForget, dispatchPeopleProposalForgetInspect } from './operations/people-proposal-forget.js';
import { dispatchPeopleProposal } from './operations/people-propose.js';
import { createPeopleSubjectResolver } from './operations/people-subject.js';
import { dispatchPeopleRedaction } from './operations/people-owner-action.js';
import { dispatchPeopleOwnerMutation } from './operations/people-owner-mutations.js';
import { createPeopleBrowserOwnerAction } from './operations/people-browser-owner-actions.js';
import { dispatchPeopleProposalTransition } from './operations/people-write.js';
import { createPeopleReads } from './operations/people-read.js';
import { dispatchProfileProposalCapture } from './operations/profile-proposal-capture.js';
import { createProfileProposalDecisionDispatcher } from './operations/profile-proposal-decisions.js';
import { dispatchPublishedEvidenceSource } from './operations/published-evidence-source.js';
import { dispatchProfileApproval } from './operations/profile-approval.js';
import { dispatchProfile } from './operations/profile.js';
import { dispatchPerspective } from './operations/perspective.js';
import { dispatchProjectIndex } from './operations/project-index-state.js';
import {
  dispatchCueInvocation,
  dispatchRecallAnchors,
  dispatchRecallCandidate,
  dispatchRecallEvent,
  dispatchRecallStats,
  dispatchRecallTimeline,
} from './operations/recall-read.js';
import { dispatchRecallLifecycle } from './operations/recall-lifecycle.js';
import { dispatchRecallTrajectory } from './operations/recall-trajectories.js';
import { dispatchRecallPersist } from './operations/recall-write.js';
import { RecallMetricsReader } from './recall-metrics-reader.js';
import { dispatchSearchAnswerPublication } from './operations/search-answer-publication.js';
import { dispatchSearchAnswerRead } from './operations/search-answer-read.js';
import { dispatchSearchAnswerWrite } from './operations/search-answer-write.js';
import { SearchOperations } from './operations/search.js';
import { createTasteProposalCaptureDispatcher } from './operations/taste-proposal-capture.js';
import { createTasteProposalDispatch } from './operations/taste-proposal-decisions.js';
import { createTasteWriteDispatch } from './operations/taste-write.js';
import { createTasteViewDispatch } from './operations/taste-view.js';
import { createTasteDispatch } from './operations/taste.js';
import { createTasteObservatory } from './taste-observatory-runtime.js';
import { TasteMemoryReader } from './taste/TasteMemoryReader.js';
import { TasteMemoryLifecycleStore } from './taste/TasteMemoryLifecycleStore.js';
import { FileTasteRepository } from './taste/TasteRepository.js';
import { FileProfileRepository } from './profile/FileProfileRepository.js';
import { ProfileMemoryLifecycleStore } from './profile/ProfileMemoryLifecycleStore.js';
import { renderUserCapsuleSection } from './profile/profile-contract.js';

/** The internal admission call made between loading actions and declaring healthy. */
export const MEMORY_DESCRIBE_METHOD = 'memory.describe';

/** The single typed business entry point. */
export const MEMORY_DISPATCH_METHOD = 'memory.dispatch';

function memoryDescriptor({ tasteReady, tasteViewReady, projectReady, diaryReady, messageSearchReady, distillationReady, globalRebuildReady, observatoryReady, recallPageReady, recallLifecycleReady, recallTrajectoryReady,
  cueBatchReady, cueToolsReady, cueInvocationReady, peopleReadReady, peopleOwnerReady, peopleListReady, peopleSourceReady, peopleSubjectReady, curationReady, queryReplayReady, libraryReadReady, pageDocumentReady, peopleOwnerMutationsReady, peopleBrowserOwnerActionsReady, peopleRedactionReady, peopleDeferredReadReady, peopleDeferredActionReady, eventCorrectionReady, eventCorrectionCaptureReady, eventOwnerActionReady, tasteProposalReady, tasteProposalWriteReady, tasteProposalCaptureReady, entityProposalReady, entityProposalCaptureReady, profileProposalReady, profileProposalCaptureReady, publishedSourceReady, approvalReadReady, navigationSourceReady, searchAnswerReadReady, searchAnswerPublicationReady, threadOverviewReady, peopleForgetReady, peopleProposalWriteReady, peopleDeferWriteReady, peopleAbstainReady }: {
  tasteReady: boolean;
  tasteViewReady: boolean;
  projectReady: boolean;
  diaryReady: boolean;
  messageSearchReady: boolean;
  distillationReady: boolean;
  globalRebuildReady: boolean;
  observatoryReady: boolean;
  cueBatchReady: boolean;
  cueToolsReady: boolean;
  cueInvocationReady: boolean;
  recallPageReady: boolean;
  recallLifecycleReady: boolean;
  recallTrajectoryReady: boolean;
  peopleReadReady: boolean;
  peopleOwnerReady: boolean;
  peopleListReady: boolean;
  peopleSourceReady: boolean;
  peopleSubjectReady: boolean;
  curationReady: boolean;
  queryReplayReady: boolean;
  libraryReadReady: boolean;
  pageDocumentReady: boolean;
  peopleOwnerMutationsReady: boolean;
  peopleBrowserOwnerActionsReady: boolean;
  peopleRedactionReady: boolean;
  peopleDeferredReadReady: boolean;
  peopleDeferredActionReady: boolean;
  eventCorrectionReady: boolean;
  eventCorrectionCaptureReady: boolean;
  eventOwnerActionReady: boolean;
  tasteProposalReady: boolean;
  tasteProposalWriteReady: boolean;
  tasteProposalCaptureReady: boolean;
  entityProposalReady: boolean;
  entityProposalCaptureReady: boolean;
  profileProposalReady: boolean;
  profileProposalCaptureReady: boolean;
  publishedSourceReady: boolean;
  approvalReadReady: boolean;
  navigationSourceReady: boolean;
  searchAnswerReadReady: boolean;
  searchAnswerPublicationReady: boolean;
  threadOverviewReady: boolean;
  peopleForgetReady: boolean;
  peopleProposalWriteReady: boolean;
  peopleDeferWriteReady: boolean;
  peopleAbstainReady: boolean;
}): MemoryDescriptor {
  return {
    protocolMajor: MEMORY_PROTOCOL_MAJOR,
    operations: [
      ...MEMORY_REQUIRED_OPERATIONS,
      ...MEMORY_SEARCH_OPERATIONS,
      'search.callback_evidence',
      ...(messageSearchReady ? ['search.messages'] : []),
      ...(projectReady ? [...governanceOperations, ...knowledgeOperations, 'perspectives.run'] : []),
      ...(queryReplayReady ? ['f163.query_replay'] : []),
      ...(libraryReadReady ? libraryReadOperations : []),
      ...(pageDocumentReady ? libraryPageDocumentOperations : []),
      ...(peopleOwnerMutationsReady ? ['people.claim.correct', 'people.claim.retire', 'people.event.amend'] : []),
      ...(peopleBrowserOwnerActionsReady ? ['people.owner.action'] : []),
      ...(peopleRedactionReady ? ['people.redact'] : []),
      ...(peopleForgetReady ? ['people.forget'] : []),
      ...(peopleProposalWriteReady ? ['people.propose'] : []),
      ...(peopleDeferWriteReady ? ['people.defer'] : []),
      ...(peopleAbstainReady ? ['people.abstain'] : []),
      ...(peopleDeferredReadReady ? ['people.deferred.list'] : []),
      ...(peopleDeferredActionReady ? ['people.deferred.action'] : []),
      ...(distillationReady ? distillationOperations : []),
      ...(globalRebuildReady ? [INDEX_GLOBAL_REBUILD] : []),
      'memory.reflect',
      ...(curationReady ? ['curation.config.get', 'curation.config.set', 'curation.status'] : []),
      ...(peopleReadReady ? ['people.recall', 'people.drill', 'people.proposal.status'] : []),
      ...(peopleOwnerReady ? ['people.owner.get', 'people.owner.usage'] : []),
      ...(peopleListReady ? ['people.owner.list'] : []),
      ...(peopleSourceReady ? ['people.owner.source'] : []),
      ...(peopleSubjectReady ? ['people.subject_proof'] : []),
      ...(observatoryReady ? ['taste.observatory'] : []),
      ...(diaryReady ? ['library.diary.project'] : []),
      'index.status',
      INDEX_DOCUMENTS_COMMIT,
      INDEX_DOCUMENTS_MAINTAIN,
      ...(projectReady ? [INDEX_PROJECT_DOCUMENTS, INDEX_SUMMARY_COMMIT, INDEX_SUMMARY_MAINTAIN, INDEX_THREADS_RECALL, INDEX_THREADS_WRITE, INDEX_VECTORS_COMMIT, INDEX_VECTORS_PREPARE, INDEX_VECTORS_FINISH, INDEX_VECTORS_MAINTAIN] : []),
      'recall.stats',
      'recall.metrics',
      'recall.metrics.cross_cat',
      ...(recallLifecycleReady ? ['recall.ledger', 'recall.lifecycle.three_axis', 'recall.lifecycle.verification_events', 'recall.lifecycle.traces'] : []),
      ...(recallTrajectoryReady ? ['recall.trajectories.list', 'recall.trajectories.verify_pending', 'recall.trajectories.signals'] : []),
      'recall.timeline',
      'recall.event',
      'recall.candidate',
      'recall.persist',
      'recall.anchors',
      'recall.anchors.refresh',
      'cue.invocation',
      ...(recallPageReady ? ['cue.recall_page', 'cue.recall_page_stats', 'cue.recall_thread_events'] : []),
      ...(cueBatchReady ? ['cue.batch_read', 'cue.matter_read'] : []),
      'cue.source_summary',
      ...(cueToolsReady ? ['cue.prepare', 'cue.drill', 'cue.outcome'] : []),
      ...(cueInvocationReady ? cueInvocationOperations : []),
      SEARCH_ANSWER_WRITE,
      ...Object.keys(memoryProjectIndexResponses),
      ...Object.keys(matterOutputSchemas),
      ...Object.keys(eventOutputSchemas),
      'event.read_usage',
      'event.view.list', 'event.view.detail', 'event.view.source',
      ...(eventOwnerActionReady ? ['event.owner_action', 'event.owner_action_recover'] : []),
      ...(eventCorrectionReady ? ['event.correction.get', 'event.correction.decide'] : []),
      ...(eventCorrectionCaptureReady ? ['event.correction.propose'] : []),
      ...(tasteProposalReady ? ['taste.proposal.get', 'taste.proposal.preview'] : []),
      ...(tasteProposalWriteReady ? ['taste.proposal.decide'] : []),
      ...(tasteProposalCaptureReady ? ['taste.propose'] : []),
      ...(entityProposalReady ? ['entity.proposal.decide'] : []),
      ...(entityProposalCaptureReady ? ['entity.propose'] : []),
      ...(profileProposalReady ? ['profile.proposal.get', 'profile.proposal.decide'] : []),
      ...(profileProposalCaptureReady ? ['profile.propose'] : []),
      ...(publishedSourceReady ? ['evidence.published_source'] : []),
      ...(approvalReadReady ? ['approvals.read'] : []),
      ...(navigationSourceReady ? ['search.navigation_source'] : []),
      ...(searchAnswerReadReady ? ['search.answer.read'] : []),
      ...(searchAnswerPublicationReady ? ['search.answer.publication'] : []),
      ...(threadOverviewReady ? ['cue.thread_overview.resolve', 'cue.thread_overview.read'] : []),
      ...Object.keys(profileOutputSchemas),
      CAPSULE_APPROVAL_OPERATION,
      CORPUS_APPROVAL_OPERATION,
      PRIMER_APPROVAL_OPERATION,
      ...Object.keys(entityOutputSchemas),
      ...(tasteReady ? [...Object.keys(tasteBrowseOutputSchemas), ...Object.keys(tasteWriteOutputSchemas)] : []),
      ...(tasteViewReady ? tasteViewOperations : []),
    ],
    storageFormat: MEMORY_STORAGE_FORMAT,
  };
}

function requireMemoryPorts(host: ModulePluginHostShape): MemoryHostPorts {
  const ports = host as ModulePluginHostShape & {
    memoryDatabase?: Partial<MemoryHostPorts['memoryDatabase']>;
    memoryData?: Partial<MemoryHostPorts['memoryData']>;
    memoryThreadKv?: Partial<MemoryHostPorts['memoryThreadKv']>;
    memoryEmbedding?: Partial<MemoryHostPorts['memoryEmbedding']>;
    memorySource?: Partial<MemoryHostPorts['memorySource']>;
  };
  for (const [name, methods] of [
    ['memoryThreadKv', ['get', 'list', 'compareAndSet', 'delete']],
    ['memorySource', ['caller', 'assertCurrent', 'publishMatterChange', 'canReadThread', 'readMessage', 'currentTrigger']],
  ] as const) {
    const port = ports[name] as Record<string, unknown> | undefined;
    if (!port || methods.some((method) => typeof port[method] !== 'function')) {
      throw new TypeError(`memory plugin requires the authorized Host ${name} port`);
    }
  }
  const { memoryDatabase, memoryData } = ports;
  if (ports.memoryEmbedding !== undefined && typeof ports.memoryEmbedding?.embedQuery !== 'function') {
    throw new TypeError('memory plugin requires a valid Host memoryEmbedding port when supplied');
  }
  if (memoryDatabase?.storageFormat !== MEMORY_STORAGE_FORMAT || !isAbsolute(memoryDatabase.canonicalPath ?? '')) {
    throw new TypeError('memory plugin requires the canonical Host evidence DB and storage format');
  }
  if (
    !isAbsolute(memoryData?.dataDir ?? '') ||
    (memoryData?.eventDbPath !== ':memory:' && !isAbsolute(memoryData?.eventDbPath ?? '')) ||
    (memoryData?.tasteProjectRoot !== undefined && !isAbsolute(memoryData.tasteProjectRoot)) ||
    (memoryData?.globalDbPath !== undefined && memoryData.globalDbPath !== ':memory:' && !isAbsolute(memoryData.globalDbPath))
  ) {
    throw new TypeError('memory plugin requires the canonical Host Profile and Event data locations');
  }
  const globalScope = memoryData?.globalKnowledge;
  if (globalScope && (
    typeof globalScope.ownerUserId !== 'string' || !globalScope.ownerUserId.trim() ||
    !isAbsolute(memoryData?.globalDbPath ?? '') ||
    !isAbsolute(globalScope.skillsRoot ?? '') ||
    !isAbsolute(globalScope.memoryRoot ?? '') ||
    (globalScope.personalDbPath !== undefined && !isAbsolute(globalScope.personalDbPath))
  )) {
    throw new TypeError('memory plugin requires configured global knowledge source and database locations');
  }
  return ports as ModulePluginHostShape & MemoryHostPorts;
}

async function activate(ports: MemoryHostPorts) {
  const storage = await openMemoryStorage(ports);
  const recallMetrics = new RecallMetricsReader(storage.db.name);
  const { memorySource, memoryData } = ports;
  const { admitMessageSearch, projectMessageSearchCandidates, lookupMessageSearchDecisions, assertCurrent,
    resolveRecallInvocation, isRecallThreadOwned, admitRecallLifecycle, admitRecallTrajectory, isOwnedRecallTrajectoryInvocation, readRecallTrajectoryDecisionFacts, admitCueInvocation, caller } = memorySource;
  const observatory = memoryData.tasteProjectRoot && memoryData.tasteOwnerUserId && resolveRecallInvocation && isRecallThreadOwned
    && createTasteObservatory(storage.db, new FileTasteRepository(memoryData.tasteProjectRoot), memoryData.tasteOwnerUserId,
      { resolveRecallInvocation, isRecallThreadOwned, assertCurrent, caller });
  const messageSearch = admitMessageSearch && projectMessageSearchCandidates
    ? { admitMessageSearch, projectMessageSearchCandidates, lookupMessageSearchDecisions, assertCurrent }
    : undefined;
  const entityNudgeHooks = createEntityNudgeHooks(storage, memorySource);
  const turnHooks = ports.memoryAsrPersonMemoryPresentation
    ? createAsrPersonMemoryPresentation(memorySource, ports.memoryAsrPersonMemoryPresentation, entityNudgeHooks)
    : entityNudgeHooks;
  const kv = new ThreadKvOperations(ports.memoryThreadKv);
  const matter = createMatterService(storage, memorySource);
  const cueTools = await createCueTools(storage, ports, matter);
  const peopleOwnerId = memoryData.projectIndex?.ownerUserId ?? memoryData.diaryOwnerUserId ?? memoryData.tasteOwnerUserId;
  const libraryRead = ports.memoryLibraryRead && memoryData.projectIndex &&
    createLibraryRead(ports.memoryLibraryRead, memoryData.projectIndex.docsRoot);
  const curation = ports.memoryCuration && peopleOwnerId && createCurationRuntime({
    storage, source: ports.memoryCuration, owner: peopleOwnerId, assertCurrent,
  });
  const peopleReads = ports.memoryPeopleRead && await createPeopleReads(storage, memorySource, ports.memoryPeopleRead, peopleOwnerId);
  const peopleBrowserOwnerAction = ports.memoryPeopleBrowserOwnerActions && peopleOwnerId &&
    createPeopleBrowserOwnerAction(memorySource, ports.memoryPeopleBrowserOwnerActions, peopleOwnerId, ports.memoryPeopleRead);
  const peopleRegistry = ports.memoryPeopleRead && (ports.memoryPeopleSubject || ports.memoryPeopleDeferredCapture)
    ? new EntityRegistryStore(storage.db) : undefined;
  const peopleSubject = peopleRegistry && ports.memoryPeopleRead && ports.memoryPeopleSubject &&
    createPeopleSubjectResolver(peopleRegistry, memorySource, ports.memoryPeopleRead, ports.memoryPeopleSubject);
  const entity = createEntityDispatch(storage, memorySource);
  const approvalRead = ports.memoryApprovalSource && createMemoryApprovalRead(storage, memorySource, ports.memoryApprovalSource);
  const entityProposals = ports.memoryEntityProposals && createEntityProposalDispatch(storage, memorySource, ports.memoryEntityProposals);
  const taste = memoryData.tasteProjectRoot && createTasteDispatch(storage.db, memoryData.tasteProjectRoot, memorySource);
  const tasteView = ports.memoryTasteBrowse && memoryData.tasteProjectRoot && memoryData.tasteOwnerUserId &&
    createTasteViewDispatch({
      owner: memoryData.tasteOwnerUserId,
      repository: new FileTasteRepository(memoryData.tasteProjectRoot),
      lifecycle: new TasteMemoryLifecycleStore(storage.db),
      source: memorySource,
      native: ports.memoryTasteBrowse,
      ...(observatory ? { readObservatory: async (includePrivate: boolean) => {
        const snapshot = await observatory.dispatch({ operation: 'taste.observatory', input: {
          includePrivate, includeDimensionHints: true,
        } });
        return 'entries' in snapshot ? snapshot : null;
      } } : {}),
    });
  const profileRepository = new FileProfileRepository({ dataDir: memoryData.dataDir });
  const capsules = new Map<string, SessionInitResult['fragments'][number]>();
  const refreshCapsule = (userId: string) => {
    capsules.delete(userId);
    try {
      const capsule = profileRepository.readCapsule(userId);
      if (!capsule) return;
      const text = renderUserCapsuleSection(capsule.content);
      if (text) capsules.set(userId, { id: 'profile-capsule', section: 'identity_context', text, fingerprint: capsule.revision });
    } catch (error) {
      console.warn('[memory] Profile opening projection unavailable', error);
    }
  };
  const { globalDbPath, globalKnowledge } = memoryData;
  const startupOwner = memoryData.projectIndex?.ownerUserId ?? memoryData.tasteOwnerUserId ??
    memoryData.diaryOwnerUserId ?? globalKnowledge?.ownerUserId;
  if (startupOwner) refreshCapsule(startupOwner);
  const distillation = startupOwner && globalDbPath && createDistillation(storage, memorySource,
    { dataDir: memoryData.dataDir, globalDbPath, ownerUserId: startupOwner });
  let personalProjection: ReturnType<typeof openKnowledgeProjection> | undefined;
  const globalRebuild = globalKnowledge && globalDbPath && distillation &&
    createGlobalKnowledgeRebuild(storage, memorySource, {
      ...globalKnowledge,
      distilledRoot: join(memoryData.dataDir, 'distilled-truths'),
      openGlobal: distillation.openGlobalProjection,
      openPersonal: () => globalKnowledge.personalDbPath
        ? (personalProjection ??= openKnowledgeProjection(globalKnowledge.personalDbPath, [storage.db.name, globalDbPath]))
        : undefined,
    });
  const diary = memoryData.diaryOwnerUserId && createDiaryProjection(storage, memorySource, memoryData.dataDir, memoryData.diaryOwnerUserId);
  const profile = new ProfileMemoryLifecycleStore({
    db: storage.db,
    repository: profileRepository,
  });
  const { memoryRecallPage } = ports;
  const recallTaste = memoryRecallPage && memoryData.tasteProjectRoot && memoryData.tasteOwnerUserId
    ? {
        owner: memoryData.tasteOwnerUserId,
        repository: new FileTasteRepository(memoryData.tasteProjectRoot),
        lifecycle: new TasteMemoryLifecycleStore(storage.db),
      }
    : undefined;
  const recallOwnerView = memoryRecallPage && ((owner: string) => createRecallCueSourceView({
    owner, native: memoryRecallPage, profile, events: storage.events, people: ports.memoryPeopleRead, taste: recallTaste,
  }));
  const profileProposals = ports.memoryProfileProposals && createProfileProposalDecisionDispatcher(
    memorySource, ports.memoryProfileProposals, async (request) => {
      const result = await dispatchProfileApproval(profileRepository, storage, memorySource, request);
      if (request.operation === CAPSULE_APPROVAL_OPERATION && result.outcome === 'written')
        refreshCapsule((await memorySource.caller()).userId);
      return result;
    },
  );
  const search = new SearchOperations(storage.db, ports.memoryEmbedding, () => memorySource.assertCurrent());
  const pageDocuments = ports.memoryPageDocuments && memoryData.projectIndex &&
    createMemoryPageDocuments(ports.memoryPageDocuments, search, memorySource, memoryData.projectIndex.ownerUserId);
  const cueInvocation = ports.memoryCueInvocation && createCueInvocation(storage, memorySource, ports.memoryCueInvocation);
  const projectIndexClaims = new Set<string>();
  const documents = memoryData.projectIndex && new ProjectDocumentIndex(storage, memoryData.projectIndex);
  const knowledge = documents && memoryData.projectIndex && createKnowledgeFeed(storage.db, memorySource,
    { dataDir: memoryData.dataDir, docsRoot: memoryData.projectIndex.docsRoot, ownerUserId: memoryData.projectIndex.ownerUserId },
    (paths, assertCurrent) => documents.update(paths, assertCurrent), ports.memoryKnowledgeCollections);
  const tasteWriter = memoryData.tasteProjectRoot && createTasteWriteDispatch(
    storage, memoryData.tasteProjectRoot, memorySource, {
      publisherName: memoryData.tastePublisherName,
      onPublished: documents ? () => {
        void documents.rebuild().catch((error) => console.warn('[memory] Taste projection refresh failed', error));
      } : undefined,
    },
  );
  try {
    if (tasteWriter && memoryData.tasteOwnerUserId) await tasteWriter.importCandidates(memoryData.tasteOwnerUserId);
  } catch (error) {
    console.warn('[memory] Taste takeaway candidate import failed', error);
  }
  const eventCorrections = createEventCorrectionDispatcher(storage, memorySource, ports.memoryEventCorrection);
  const eventPage = await createEventPageDispatcher(storage, memorySource, ports.memoryEventPage);
  const tasteProposals = ports.memoryTasteProposals &&
    createTasteProposalDispatch(memorySource, ports.memoryTasteProposals, tasteWriter ? tasteWriter.writeProposal : undefined);
  const tasteCapture = ports.memoryTasteProposalCapture && createTasteProposalCaptureDispatcher(
    memorySource, ports.memoryTasteProposalCapture, memoryData.tasteProjectRoot && memoryData.tasteOwnerUserId
      ? new TasteMemoryReader(new FileTasteRepository(memoryData.tasteProjectRoot), memoryData.tasteOwnerUserId, {
        lifecycle: new TasteMemoryLifecycleStore(storage.db),
      }) : undefined,
  );
  const pendingTasteWrites = new Set<Promise<unknown>>();
  const descriptor = memoryDescriptor({
    tasteReady: Boolean(taste), tasteViewReady: Boolean(tasteView), projectReady: Boolean(documents), diaryReady: Boolean(diary),
    eventCorrectionReady: Boolean(ports.memoryEventCorrection),
    eventCorrectionCaptureReady: Boolean(ports.memoryEventCorrectionCapture),
    eventOwnerActionReady: Boolean(ports.memoryEventPage), tasteProposalReady: Boolean(tasteProposals),
    tasteProposalWriteReady: Boolean(tasteProposals && tasteWriter),
    tasteProposalCaptureReady: Boolean(tasteCapture),
    entityProposalReady: Boolean(entityProposals),
    entityProposalCaptureReady: Boolean(ports.memoryEntityProposalCapture),
    profileProposalReady: Boolean(profileProposals),
    profileProposalCaptureReady: Boolean(ports.memoryProfileProposalCapture),
    publishedSourceReady: Boolean(documents && memoryData.projectIndex?.publishedRoot),
    approvalReadReady: Boolean(approvalRead),
    navigationSourceReady: Boolean(ports.memoryMessageNavigation),
    searchAnswerReadReady: Boolean(ports.memorySearchAnswerRead),
    searchAnswerPublicationReady: Boolean(ports.memorySearchAnswerPublication),
    threadOverviewReady: Boolean(ports.memoryThreadOverview),
    peopleForgetReady: Boolean(ports.memoryPeopleProposalForgetRead && ports.memoryPeopleProposalForgetWrite && ports.memoryPeoplePersonForget),
    peopleProposalWriteReady: Boolean(ports.memoryPeopleRead?.readProposalMessage && ports.memoryPeopleWrite?.changePublication && ports.memoryPeoplePublication),
    peopleDeferWriteReady: Boolean(peopleRegistry && ports.memoryPeopleRead?.readProposalMessage && ports.memoryPeopleDeferredCapture?.bindDeferredCaptureReentry && ports.memoryPeopleDeferredCapture.rearmDeferredCapture && ports.memoryPeopleOpportunity),
    peopleAbstainReady: Boolean(ports.memoryPeopleOpportunity),
    messageSearchReady: Boolean(messageSearch), distillationReady: Boolean(distillation),
    globalRebuildReady: Boolean(globalRebuild), observatoryReady: Boolean(observatory),
    cueBatchReady: Boolean(admitCueInvocation), cueToolsReady: Boolean(cueTools), peopleReadReady: Boolean(peopleReads),
    cueInvocationReady: Boolean(cueInvocation),
    recallPageReady: Boolean(admitCueInvocation && memoryData.projectIndex && ports.memoryRecallPage),
    recallLifecycleReady: Boolean(admitRecallLifecycle),
    recallTrajectoryReady: Boolean(admitRecallTrajectory && isOwnedRecallTrajectoryInvocation && readRecallTrajectoryDecisionFacts),
    peopleOwnerReady: Boolean(peopleReads && peopleOwnerId),
    curationReady: Boolean(curation),
    queryReplayReady: Boolean(memoryData.projectIndex && memorySource.admitQueryReplay && memorySource.resolveQueryReplay),
    libraryReadReady: Boolean(libraryRead),
    pageDocumentReady: Boolean(pageDocuments),
    peopleOwnerMutationsReady: Boolean(ports.memoryPeopleOwnerMutations),
    peopleBrowserOwnerActionsReady: Boolean(peopleBrowserOwnerAction),
    peopleRedactionReady: Boolean(ports.memoryPeopleRedaction),
    peopleDeferredReadReady: Boolean(ports.memoryPeopleDeferredRead && ports.memoryPeopleRead),
    peopleDeferredActionReady: Boolean(ports.memoryPeopleDeferredActions ||
      (ports.memoryPeopleOpportunity?.bindDeferredDispose && ports.memoryPeopleOpportunity.applyDeferredDispose)),
    peopleSubjectReady: Boolean(peopleSubject),
    peopleListReady: Boolean(peopleReads && peopleOwnerId && ports.memoryPeopleRead?.scanPeople),
    peopleSourceReady: Boolean(peopleReads && peopleOwnerId && ports.memoryPeopleRead?.readOwnerMessage),
  });
  return {
    dispose: async () => {
      await recallMetrics.close();
      await Promise.allSettled(pendingTasteWrites);
      if (knowledge) await knowledge.close();
      if (observatory) await observatory.close();
      await documents?.close();
      await storage.close();
      turnHooks.close();
      if (diary) diary.close();
      if (distillation) distillation.close();
      personalProjection?.close();
    },
    actions: {
      'memory.turnOpening': turnHooks.init,
      'memory.turnClosed': turnHooks.ended,
      'deferredPeople.runDaily': (input: unknown, context?: import('@clowder-ai/plugin-sdk').PluginActionContext & { signal?: AbortSignal }) =>
        ports.memoryDeferredPersonDaily ? runDeferredPersonDaily(ports.memoryDeferredPersonDaily, input, context?.signal) : { processed: 0 },
      'curation.runScheduled': (input: unknown, context?: import('@clowder-ai/plugin-sdk').PluginActionContext & { signal?: AbortSignal }) =>
        curation ? curation.runScheduled(input, context?.signal) : { processed: 0 },
      'memory.sessionOpening': (input: unknown, caller?: import('@clowder-ai/plugin-sdk').PluginActionContext): SessionInitResult => {
        const scope = input as SessionInitPayload | null;
        if (!scope || !caller || caller.userId !== scope.ownerUserId || caller.catId !== scope.catId ||
          caller.threadId !== scope.threadId) return { fragments: [] };
        const fragment = capsules.get(caller.userId);
        return { fragments: fragment ? [fragment] : [] };
      },
      // Admission probe. Business-parameter free: a Host must be able to ask
      // "what do you speak?" before it trusts any business call.
      [MEMORY_DESCRIBE_METHOD]: () => ({ ...descriptor, matterDescriptionRoles: true }),
      [MEMORY_DISPATCH_METHOD]: (input: unknown, caller?: import('@clowder-ai/plugin-sdk').PluginActionContext & { signal?: AbortSignal }) => {
        const operation = (input as { operation?: unknown } | null)?.operation;
        if (typeof operation === 'string') {
          if (cueInvocation && cueInvocationOperations.some((candidate) => candidate === operation))
            return cueInvocation(input, caller?.signal);
          if (libraryRead && libraryReadOperations.some((candidate) => candidate === operation)) return libraryRead(input);
          if (pageDocuments && libraryPageDocumentOperations.some((candidate) => candidate === operation))
            return pageDocuments(input, caller?.signal);
          if (ports.memoryPeopleRedaction && (operation === 'people.redact' ||
            (operation === 'people.owner.action' && (input as { input?: { action?: unknown } }).input?.action === 'redact_item')))
            return dispatchPeopleRedaction(memorySource, ports.memoryPeopleRedaction, input);
          if (ports.memoryPeopleOwnerMutations &&
            (operation === 'people.claim.correct' || operation === 'people.claim.retire' || operation === 'people.event.amend'))
            return dispatchPeopleOwnerMutation(memorySource, ports.memoryPeopleOwnerMutations, input);
          if (peopleBrowserOwnerAction && operation === 'people.owner.action') {
            const action = (input as { input?: { action?: unknown } }).input?.action;
            if (action === 'correct_claim' || action === 'retire_claim' || action === 'amend_event')
              return peopleBrowserOwnerAction(input);
          }
          if (operation.startsWith('event.view.')) return eventPage(input);
          if ((operation === 'event.owner_action' || operation === 'event.owner_action_recover') && ports.memoryEventPage) {
            return dispatchEventOwnerAction(storage.events, memorySource, ports.memoryEventPage, input);
          }
          if (operation === 'event.read_usage' || operation === 'event.correction.get' || operation === 'event.correction.decide')
            return eventCorrections(input);
          if (operation === 'event.correction.propose' && ports.memoryEventCorrectionCapture)
            return dispatchEventCorrectionCapture(storage.events, memorySource, ports.memoryEventCorrectionCapture, input);
          if (tasteProposals && (operation === 'taste.proposal.get' || operation === 'taste.proposal.preview' || operation === 'taste.proposal.decide')) {
            const pending = tasteProposals(input);
            pendingTasteWrites.add(pending);
            return pending.finally(() => pendingTasteWrites.delete(pending));
          }
          if (operation === 'taste.propose' && tasteCapture) return tasteCapture(input);
          if (operation === 'entity.propose' && ports.memoryEntityProposalCapture)
            return dispatchEntityProposalCapture(memorySource, ports.memoryEntityProposalCapture, input);
          if (operation === 'entity.proposal.decide' && entityProposals) return entityProposals(input);
          if (operation === 'profile.propose' && ports.memoryProfileProposalCapture)
            return dispatchProfileProposalCapture(profile, memorySource, ports.memoryProfileProposalCapture, input);
          if ((operation === 'profile.proposal.get' || operation === 'profile.proposal.decide') && profileProposals)
            return profileProposals(input);
          if (operation === 'approvals.read' && approvalRead) return approvalRead(input);
          if ((operation === 'cue.thread_overview.resolve' || operation === 'cue.thread_overview.read') && ports.memoryThreadOverview)
            return dispatchThreadOverview(storage.db, memorySource, ports.memoryThreadOverview, input, caller?.signal);
          if (operation === 'search.answer.publication' && ports.memorySearchAnswerPublication)
            return dispatchSearchAnswerPublication(storage, memorySource, ports.memorySearchAnswerPublication, input, caller?.signal);
          if (operation === 'search.answer.read' && ports.memorySearchAnswerRead)
            return dispatchSearchAnswerRead(storage.db, memorySource, ports.memorySearchAnswerRead, input, caller?.signal);
          if (operation === 'search.navigation_source' && ports.memoryMessageNavigation)
            return dispatchMessageNavigationSource(storage.db, ports.memoryMessageNavigation, memorySource.assertCurrent, input, caller?.signal);
          if (operation === 'evidence.published_source' && memoryData.projectIndex)
            return dispatchPublishedEvidenceSource(documents, memorySource, memoryData.projectIndex.ownerUserId, input);
          if (operation === 'people.abstain')
            return dispatchPeopleAbstain(memorySource, (input as { input?: unknown }).input, ports.memoryPeopleOpportunity);
          if (operation === 'people.defer' && peopleRegistry && ports.memoryPeopleDeferredCapture && ports.memoryPeopleRead)
            return dispatchPeopleDefer(peopleRegistry, memorySource, ports.memoryPeopleRead, ports.memoryPeopleDeferredCapture,
              (input as { input?: unknown }).input, undefined, ports.memoryPeopleOpportunity);
          if (operation === 'people.deferred.list' && ports.memoryPeopleDeferredRead && ports.memoryPeopleRead)
            return dispatchPeopleDeferredList(memorySource, ports.memoryPeopleDeferredRead, ports.memoryPeopleRead, (input as { input?: unknown }).input);
          if (operation === 'people.deferred.action' && ports.memoryPeopleOpportunity &&
              (input as { input?: { action?: unknown } }).input?.action === 'dispose')
            return dispatchPeopleDeferredDispose(memorySource, ports.memoryPeopleOpportunity, (input as { input?: unknown }).input);
          if (operation === 'people.deferred.action' && ports.memoryPeopleDeferredActions &&
            (input as { input?: { confirmed?: unknown } }).input?.confirmed === true)
            return dispatchPeopleOwnerDeferredAction(memorySource, ports.memoryPeopleDeferredActions, (input as { input?: unknown }).input);
          if (operation === 'people.forget' && ports.memoryPeopleProposalForgetRead &&
            (input as { input?: { inspect?: unknown } }).input?.inspect === true)
            return dispatchPeopleProposalForgetInspect(memorySource, ports.memoryPeopleProposalForgetRead, input);
          if (operation === 'people.forget' && ports.memoryPeopleProposalForgetRead && ports.memoryPeopleProposalForgetWrite) {
            const kind = (input as { input?: { kind?: unknown } }).input?.kind;
            if (kind === 'browser_proposal' || kind === 'callback_proposal')
              return dispatchPeopleProposalForget(memorySource, ports.memoryPeopleProposalForgetRead, ports.memoryPeopleProposalForgetWrite, input);
          }
          if (operation === 'people.forget' && ports.memoryPeoplePersonForget) {
            const kind = (input as { input?: { kind?: unknown } }).input?.kind;
            if (kind === 'browser_person' || kind === 'callback_person') return dispatchPeoplePersonForget(memorySource, ports.memoryPeoplePersonForget, input);
          }
          if (operation === 'people.subject_proof' && peopleSubject)
            return peopleSubject((input as { input?: unknown }).input);
          if (operation === 'people.propose' && ports.memoryPeopleRead && ports.memoryPeopleWrite?.changePublication && ports.memoryPeoplePublication) {
            return dispatchPeopleProposal({
              db: storage.db, source: memorySource, read: ports.memoryPeopleRead,
              changePublication: ports.memoryPeopleWrite.changePublication, ingress: ports.memoryPeoplePublication,
              opportunity: ports.memoryPeopleOpportunity,
            }, (input as { input?: unknown }).input);
          }
          if (operation === 'people.proposal.decide' && ports.memoryPeopleRead && ports.memoryPeopleWrite)
            return dispatchPeopleProposalTransition(memorySource, ports.memoryPeopleRead, ports.memoryPeopleWrite, (input as { input?: unknown }).input);
          if (peopleReads && (operation === 'people.recall' || operation === 'people.drill' || operation === 'people.proposal.status' ||
            operation === 'people.owner.get' || operation === 'people.owner.usage' || operation === 'people.owner.list' || operation === 'people.owner.source')) {
            return peopleReads(operation, (input as { input?: unknown }).input);
          }
          if (curation && (operation === 'curation.config.get' || operation === 'curation.config.set' || operation === 'curation.status')) {
            return curation.dispatch(input);
          }
          if (operation === 'memory.reflect') {
            reflectDispatchSchema.parse(input);
            // This is the existing manual reflector, whose deployment has no model backend configured.
            return { reflection: '[reflect not configured — use search_evidence to find project knowledge]',
              degraded: false, dispositionMode: 'off' as const };
          }
          if (operation === 'taste.observatory' && observatory) return observatory.dispatch(input);
          if (tasteView && operation.startsWith('taste.view.')) return tasteView(input);
          if (operation === 'perspectives.run' && memoryData.projectIndex) {
            return dispatchPerspective(storage.db, memorySource, search, memoryData.projectIndex, input, ports.memoryPerspectiveSource);
          }
          if (operation.startsWith('knowledge.') && knowledge) return knowledge.dispatch(input);
          if (operation === INDEX_GLOBAL_REBUILD && globalRebuild) return globalRebuild(input);
          if (operation.startsWith('distillation.') && distillation) return distillation.dispatch(input);
          if (operation === 'search.callback_evidence')
            return dispatchCallbackEvidence(storage.db, new EntityRegistryStore(storage.db), memorySource, input);
          if (operation === 'search.messages' && messageSearch) {
            return dispatchMessageSearch(storage.db, messageSearch, ports.memoryEmbedding, input, caller?.signal);
          }
          if (operation === 'library.diary.project' && diary) return diary.dispatch(input);
          if (operation === 'f163.query_replay' && memoryData.projectIndex) {
            return dispatchQueryReplay(storage.db, memorySource, memoryData.projectIndex.ownerUserId, input);
          }
          if (operation.startsWith('f163.') && memoryData.projectIndex) {
            return dispatchGovernance(storage, memorySource, memoryData.projectIndex.ownerUserId, input, memoryData.projectIndex, search);
          }
          if (operation === INDEX_DOCUMENTS_COMMIT) return dispatchIndexDocuments(storage, memorySource, input);
          if (operation === INDEX_DOCUMENTS_MAINTAIN) return dispatchIndexMaintenance(storage, memorySource, input);
          if (operation === INDEX_THREADS_RECALL && memoryData.projectIndex) {
            return dispatchThreadRecall(storage, memorySource, memoryData.projectIndex.ownerUserId, input);
          }
          if (operation === INDEX_THREADS_WRITE && memoryData.projectIndex) {
            return dispatchThreadIndexWrite(storage, memorySource, memoryData.projectIndex.ownerUserId, input);
          }
          if (operation === INDEX_SUMMARY_COMMIT && memoryData.projectIndex) {
            return dispatchSummaryCommit(storage, memorySource, memoryData.projectIndex.ownerUserId, input);
          }
          if (operation === INDEX_SUMMARY_MAINTAIN && memoryData.projectIndex) {
            return dispatchSummaryMaintenance(storage, memorySource, memoryData.projectIndex.ownerUserId, input);
          }
          if ((operation === INDEX_VECTORS_COMMIT || operation === INDEX_VECTORS_PREPARE || operation === INDEX_VECTORS_FINISH || operation === INDEX_VECTORS_MAINTAIN) && memoryData.projectIndex) {
            return dispatchIndexVectorsCommit(storage, memorySource, memoryData.projectIndex.ownerUserId, input);
          }
          if (operation === 'index.status') return dispatchIndexStatus(storage.db, input);
          if (operation === 'recall.stats') return dispatchRecallStats(storage.db, input);
          if (operation === 'recall.metrics' || operation === 'recall.metrics.cross_cat')
            return recallMetrics.dispatch(input, assertCurrent, caller?.signal);
          if (admitRecallLifecycle && (operation === 'recall.ledger' || operation.startsWith('recall.lifecycle.')))
            return dispatchRecallLifecycle(storage.db, { admitRecallLifecycle, assertCurrent }, input);
          if (admitRecallTrajectory && isOwnedRecallTrajectoryInvocation && readRecallTrajectoryDecisionFacts && operation.startsWith('recall.trajectories.'))
            return dispatchRecallTrajectory(storage, { admitRecallTrajectory, isOwnedRecallTrajectoryInvocation, readRecallTrajectoryDecisionFacts, assertCurrent }, input);
          if (operation === 'cue.recall_page_stats' && ports.memoryRecallPage && memoryData.projectIndex)
            return dispatchCueRecallPageStats(storage.db, memorySource, memoryData.projectIndex.ownerUserId, ports.memoryRecallPage, input);
          if (operation === 'cue.recall_page' && memoryData.projectIndex && memoryRecallPage && recallOwnerView)
            return dispatchCueRecallPage(storage.db, memorySource, memoryData.projectIndex.ownerUserId,
              memoryRecallPage, ports.memoryPeopleRead, input, recallOwnerView(memoryData.projectIndex.ownerUserId));
          if (operation === 'cue.recall_thread_events' && memoryRecallPage && recallOwnerView)
            return dispatchCueRecallThreadEvents(storage.db, memorySource, memoryRecallPage, ports.memoryPeopleRead, input, recallOwnerView);
          if (operation === 'recall.timeline') return dispatchRecallTimeline(storage.db, memorySource, input);
          if (operation === 'recall.event') return dispatchRecallEvent(storage.db, input);
          if (operation === 'recall.candidate') return dispatchRecallCandidate(storage.db, input);
          if (operation === 'recall.persist') return dispatchRecallPersist(storage, memorySource, input);
          if (operation === 'recall.anchors' || operation === 'recall.anchors.refresh') {
            return dispatchRecallAnchors(storage, memorySource, input);
          }
          if (operation === SEARCH_ANSWER_WRITE) return dispatchSearchAnswerWrite(storage, memorySource, input);
          if (cueTools && (operation === 'cue.prepare' || operation === 'cue.drill' || operation === 'cue.outcome')) return cueTools.dispatch(input, caller?.signal);
          if (operation === 'cue.matter_read' && admitCueInvocation) {
            return dispatchCueMatterRead(storage.db, { caller: memorySource.caller, assertCurrent, admitCueInvocation }, matter, input, caller?.signal);
          }
          if (operation === 'cue.source_summary')
            return dispatchCueSourceSummary(storage.db, memorySource, matter, input, caller?.signal);
          if (operation === 'cue.batch_read' && admitCueInvocation) {
            return dispatchCueBatchRead(storage.db, { caller: memorySource.caller, assertCurrent, admitCueInvocation }, matter, input, caller?.signal);
          }
          if (operation === 'cue.invocation') return dispatchCueInvocation(storage.db, memorySource, input);
          if (operation === INDEX_PROJECT_DOCUMENTS && documents) {
            const request = memoryProjectDocuments.parse(input).input;
            return memorySource.caller().then(async ({userId,viewer}) => {
              if (viewer.type !== 'user' || userId !== memoryData.projectIndex?.ownerUserId) {
                throw new Error('project_index_owner_required');
              }
              await memorySource.assertCurrent();
              switch (request.kind) {
                case 'start':
                  documents.start();
                  return null;
                case 'rebuild':
                  return documents.rebuild(request.force, () => memorySource.assertCurrent());
                case 'update':
                  return documents.update(request.paths, () => memorySource.assertCurrent());
                case 'exclude':
                  documents.addExcludes(request.paths);
                  return documents.rebuild(false, () => memorySource.assertCurrent());
              }
            });
          }
          if (operation.startsWith('index.project.')) {
            return dispatchProjectIndex(storage, projectIndexClaims, () => memorySource.assertCurrent(), input);
          }
          if (operation.startsWith('matter.')) return dispatchMatter(matter, memorySource.caller, input);
          if (operation.startsWith('event.')) return dispatchEvent(storage.events, memorySource, input, ports.memoryEventBrakeSource);
          if (
            operation === CAPSULE_APPROVAL_OPERATION ||
            operation === CORPUS_APPROVAL_OPERATION ||
            operation === PRIMER_APPROVAL_OPERATION
          ) {
            return dispatchProfileApproval(profileRepository, storage, memorySource, input).then(async (result) => {
              if (operation === CAPSULE_APPROVAL_OPERATION && result.outcome === 'written') refreshCapsule((await memorySource.caller()).userId);
              return result;
            });
          }
          if (operation.startsWith('profile.')) {
            const result = dispatchProfile(profile, storage, memorySource, input);
            return operation === 'profile.mutate' || operation === 'profile.recover'
              ? result.then(async (outcome) => {
                  refreshCapsule((await memorySource.caller()).userId);
                  return outcome;
                })
              : result;
          }
          if (operation.startsWith('entity.')) return entity(input);
          if (tasteWriter && Object.hasOwn(tasteWriteOutputSchemas, operation)) {
            // SDK stops admission before disposal. Let a publication which reached
            // origin finish its durable evidence before closing the database.
            const pending = tasteWriter.dispatch(input);
            pendingTasteWrites.add(pending);
            return pending.finally(() => pendingTasteWrites.delete(pending));
          }
          if (operation.startsWith('taste.') && taste) return taste(input);
        }
        return dispatchMemory(kv, search, input);
      },
    },
  };
}

export function createMemoryPluginModule(): PluginModuleEntrypoint {
  return {
    create: (manifest) => {
      // Ports are bound per created definition, never shared across
      // installations: a second Host must not inherit the first Host's grant.
      let ports: MemoryHostPorts | undefined;
      const validation = validateManifest(manifest);
      if (!validation.valid || !validation.manifest.features.some(({ id }) => id === 'memory')) {
        throw new TypeError('plugin manifest is invalid: ' + (validation.errors[0]?.message ?? 'memory feature required'));
      }
      // The Host consumes lifecycle-hook contributions. The pinned SDK understands the same
      // module ABI but its old manifest validator would reject the new contribution type.
      const checked = deepFreeze(structuredClone(validation.manifest));
      const definition = definePluginModule(() => Object.freeze({
        manifest: checked as DefinedPlugin['manifest'],
        activate: Object.freeze({ memory: () => activate(requireBoundPorts(ports)) }),
      })).create(checked);
      return {
        ...definition,
        start: (host) => {
          ports = requireMemoryPorts(host);
          return definition.start(host);
        },
      };
    },
  };
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const nested of Object.values(value)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}

function requireBoundPorts(ports: MemoryHostPorts | undefined): MemoryHostPorts {
  if (ports === undefined) {
    throw new TypeError('memory plugin requires Host-supplied authorized memory ports');
  }
  return ports;
}

export default createMemoryPluginModule();
