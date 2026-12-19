import { setImmediate as yieldToStartup } from 'node:timers/promises';
import { cueInvocationOperations } from '@clowder-ai/plugin-memory-contract/cue';
import type { SessionInitPayload, SessionInitResult, TurnEndedPayload, TurnInitPayload } from '@clowder-ai/plugin-contract';
import { validateManifest } from '@clowder-ai/plugin-contract/manifest-validation';
import { knowledgeOperations, libraryReadOperations, libraryWriteOperations } from '@clowder-ai/plugin-memory-contract/library';
import { distillationOperations, governanceOperations, reflectDispatchSchema, reflectionLedgerResults } from '@clowder-ai/plugin-memory-contract/governance';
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
import { INDEX_DOCUMENTS_COMMIT, INDEX_DOCUMENTS_MAINTAIN, INDEX_GLOBAL_REBUILD, INDEX_PROJECT_DOCUMENTS, INDEX_SUMMARY_COMMIT, INDEX_SUMMARY_MAINTAIN, INDEX_THREADS_OBSERVE, INDEX_THREADS_RECALL, INDEX_THREADS_WRITE, INDEX_VECTORS_COMMIT, INDEX_VECTORS_PREPARE, INDEX_VECTORS_FINISH, INDEX_VECTORS_MAINTAIN, memoryProjectDocuments, memoryProjectIndexResponses, memoryThreadIndexObserve } from '@clowder-ai/plugin-memory-contract/maintenance';
import { matterOutputSchemas } from '@clowder-ai/plugin-memory-contract/matter';
import {
  CAPSULE_APPROVAL_OPERATION,
  CORPUS_APPROVAL_OPERATION,
  PRIMER_APPROVAL_OPERATION,
  PROFILE_OWNER_ACTION_OPERATION,
  profileOutputSchemas,
} from '@clowder-ai/plugin-memory-contract/profile';
import { SEARCH_ANSWER_WRITE } from '@clowder-ai/plugin-memory-contract/search-answer';
import { tasteBrowseOutputSchemas, tasteViewOperations, tasteWriteOutputSchemas } from '@clowder-ai/plugin-memory-contract/taste';
import {
  type DefinedPlugin,
  definePluginModule,
  type ModulePluginHostShape,
  type PluginModuleEntrypoint,
  type PluginActionHandler,
  type PluginScheduledActionContext,
} from '@clowder-ai/plugin-sdk';

import { EntityRegistryStore } from './entity/EntityRegistry.js';
import { createEntityNudgeHooks } from './entity-nudge/entity-nudge-hooks.js';
import { createAsrPersonMemoryPresentation } from './people/asr-person-memory-presentation.js';
import type { MemoryHostPorts } from './host-port.js';
import { dispatchMessageSearch } from './message-search/dispatch.js';
import { createOwnedMessageSearchSource } from './message-search/owned-message-search-source.js';
import { dispatchMessageNavigationSource } from './message-search/navigation-source.js';
import { createTimelineNavigationSource } from './message-search/timeline-navigation-source.js';
import { createMemoryApprovalRead } from './operations/approval-read.js';
import { openMemoryStorage } from './open-memory-storage.js';
import { dispatchMemory } from './operations/dispatch.js';
import { openWorkerEntityProposals } from './operations/entity-owned-proposals.js';
import { createWorkerEntityProposalRead } from './operations/entity-proposal-reads.js';
import { createEntityDispatch } from './operations/entity.js';
import { createCurationRuntime } from './operations/curation.js';
import { createCurationHistory } from './curation/history-source.js';
import { curationMemberRuns } from './curation/member-runs.js';
import { createThreadOverviewRepository } from './curation/thread-overview-repository.js';
import { createThreadOverviewSources } from './curation/thread-overview-sources.js';
import { createDistillation, openKnowledgeProjection } from './operations/distillation.js';
import { createGlobalKnowledgeRebuild } from './operations/global-knowledge-rebuild.js';
import { dispatchCallbackEvidence } from './operations/callback-evidence.js';
import { createDiaryProjection } from './operations/diary.js';
import { createEventCorrectionDispatcher } from './operations/event-correction-proposals.js';
import { createEventOwnerActionDispatcher } from './operations/event-owner-action.js';
import { createEventOwnerSource } from './operations/event-owner-source.js';
import { openWorkerEventCorrections } from './operations/event-owned-corrections.js';
import { createEventPageDispatcher } from './operations/event-page.js';
import { dispatchEvent } from './operations/event.js';
import { dispatchGovernance } from './operations/governance.js';
import { createOwnedQueryReplay } from './operations/governance-query-replay.js';
import { ProjectDocumentIndex } from './indexer/ProjectDocumentIndex.js';
import { dispatchIndexDocuments, dispatchIndexMaintenance } from './operations/index-documents.js';
import { dispatchThreadIndexWrite, dispatchThreadRecall } from './operations/index-threads.js';
import { initializeThreadRecallCheckpoint, reconcileOwnedThreadRecalls, threadRecallHistory } from './operations/owned-thread-recall-recovery.js';
import { createOwnedThreadArchiveBackfill } from './operations/owned-thread-archive-backfill.js';
import { createOwnedThreadIndexRefresh } from './operations/owned-thread-index-refresh.js';
import { createOwnedThreadIndexSource } from './operations/owned-thread-index-source.js';
import { dispatchSummaryCommit, dispatchSummaryMaintenance } from './operations/index-summary.js';
import { dispatchIndexVectorsCommit } from './operations/index-vectors.js';
import { dispatchIndexStatus } from './operations/index-status.js';
import { createCueInvocation } from './operations/cue-invocation.js';
import { createOwnedPageDocumentRead } from './operations/library-page-document-read.js';
import { createLibraryWrite } from './operations/library-write.js';
import { createMemoryPageDocuments } from './operations/library-page-documents.js';
import { createOwnedEvidenceSearch } from './operations/evidence-search.js';
import { createOwnedLibraryCatalog } from './library/owned-library-catalog.js';
import { createLibraryVectorBackfill, libraryVectorSchedule } from './library/owned-library-vector-rebuild.js';
import { createLibraryRead } from './operations/library-read.js';
import { createKnowledgeFeed } from './operations/knowledge-feed.js';
import { createOwnedThreadKv } from './operations/kv.js';
import { createMatterService, dispatchMatter, prepareMatterOpening } from './operations/matter.js';
import { createCueTools } from './operations/cue-tools.js';
import { dispatchCueBatchRead, dispatchCueMatterRead, dispatchCueSourceSummary } from './operations/cue-read.js';
import { createOwnedThreadOverviewRead, createThreadOverviewCueRead } from './operations/thread-overview.js';
import { createThreadOverviewOpening } from './operations/thread-overview-opening.js';
import { createProactiveMemoryNudges } from './proactive-memory/turn-nudges.js';
import { dispatchCueRecallPage, dispatchCueRecallPageStats, dispatchCueRecallThreadEvents } from './operations/cue-recall-page.js';
import { createRecallCueSourceView } from './operations/recall-cue-source-view.js';
import { createOwnedRecallPageSource } from './operations/owned-recall-page-source.js';
import { runPrivateDeferredPersonDaily } from './operations/people-private-deferred-daily.js';
import { dispatchPeopleDeferredDispose, dispatchPeopleOwnerDeferredAction } from './operations/people-deferred-actions.js';
import { dispatchPeopleAbstain, dispatchPeopleDefer } from './operations/people-deferred-capture.js';
import { dispatchPeopleDeferredList } from './operations/people-deferred-read.js';
import { dispatchPeoplePersonForget } from './operations/people-person-forget.js';
import { dispatchPeopleProposalForget, dispatchPeopleProposalForgetInspect } from './operations/people-proposal-forget.js';
import { openWorkerPeopleProposals } from './operations/people-owned-proposals.js';
import { dispatchPeopleProposal } from './operations/people-propose.js';
import { createPeopleSubjectResolver } from './operations/people-subject.js';
import { dispatchPeopleRedaction } from './operations/people-owner-action.js';
import { dispatchPeopleOwnerMutation } from './operations/people-owner-mutations.js';
import { createPeopleBrowserOwnerAction } from './operations/people-browser-owner-actions.js';
import { dispatchPeopleProposalTransition } from './operations/people-write.js';
import { createPeopleReads } from './operations/people-read.js';
import { createOwnedProfileProposalCapture } from './operations/profile-owned-proposal-capture.js';
import { createOwnedProfileProposalDecisions } from './operations/profile-owned-proposal-decisions.js';
import { createProfileOwnerAction, createProfileTargetSerializer } from './operations/profile-owner-action.js';
import { dispatchPublishedEvidenceSource } from './operations/published-evidence-source.js';
import { dispatchProfileApproval } from './operations/profile-approval.js';
import { dispatchProfile } from './operations/profile.js';
import { dispatchPerspective } from './operations/perspective.js';
import { createOwnedPerspectiveFederation } from './perspectives/owned-perspective-federation.js';
import { createProjectBootstrap } from './operations/project-bootstrap.js';
import { readRecallToolUsage } from './operations/recall-tool-usage.js';
import { dispatchProjectIndex } from './operations/project-index-state.js';
import {
  dispatchCueInvocation,
  dispatchRecallAnchors,
  dispatchRecallCandidate,
  dispatchRecallEvent,
  dispatchRecallStats,
  dispatchRecallTimeline,
} from './operations/recall-read.js';
import { createOwnedRecallLifecycleSource, dispatchRecallLifecycle } from './operations/recall-lifecycle.js';
import { createOwnedRecallTrajectorySource, dispatchRecallTrajectory } from './operations/recall-trajectories.js';
import { dispatchRecallPersist } from './operations/recall-write.js';
import { recordInvocationRecall } from './operations/recall-observation.js';
import { createContinuityRecall } from './operations/continuity-recall.js';
import { createRecallShadowStore } from './operations/recall-shadow-store.js';
import { RecallMetricsReader } from './recall-metrics-reader.js';
import { dispatchSearchAnswerPublication } from './operations/search-answer-publication.js';
import { dispatchSearchAnswerRead } from './operations/search-answer-read.js';
import { dispatchSearchAnswerWrite } from './operations/search-answer-write.js';
import { SearchOperations } from './operations/search.js';
import { openWorkerTasteProposals } from './operations/taste-owned-proposals.js';
import { createTasteWriteDispatch } from './operations/taste-write.js';
import { createTasteViewDispatch } from './operations/taste-view.js';
import { createTasteDispatch } from './operations/taste.js';
import { createTasteObservatory } from './taste-observatory-runtime.js';
import { createReflectionLedger } from './operations/reflection-ledger.js';
import { recordEventAdmission } from './operations/event-live-admission.js';
import { createOwnedIndexQueryEmbedding } from './operations/vectors.js';
import { createThreadIndexQueue, threadIndexSchedule } from './operations/thread-index-queue.js';
import { createEvidenceRebuild, evidenceRebuildSchedule } from './operations/evidence-rebuild-jobs.js';
import { createSessionArchiveReflection, dailyReflectionSchedule } from './reflection/session-archive-reflection.js';
import { createPublishGovernance } from './operations/publish-governance.js';
import { MemoryCueEpisodeStore } from './cue/MemoryCueEpisodeStore.js';
import { createCueSourceDisplayDispatch } from './operations/cue-source-display.js';
import { createEvidenceCueAvailability } from './operations/cue-evidence-profile-availability.js';
import { createTasteCueDisplayDispatch } from './operations/taste-cue-display.js';
import { TasteMemoryReader } from './taste/TasteMemoryReader.js';
import { TasteMemoryLifecycleStore } from './taste/TasteMemoryLifecycleStore.js';
import { FileTasteRepository } from './taste/TasteRepository.js';
import { FileProfileRepository } from './profile/FileProfileRepository.js';
import { ProfileMemoryLifecycleStore } from './profile/ProfileMemoryLifecycleStore.js';
import { openWorkerProfileProposals } from './profile/profile-proposal-store.js';
import { createOwnedProfileIndexRefresh } from './profile/owned-profile-index.js';
import { recordObservedProfileOpenings } from './profile/native-profile-opening.js';
import { createProfileRelationshipOpening, readRelationshipOpeningCue } from './profile/profile-relationship-opening.js';
import { createProfileOpeningProjection } from './profile/profile-opening-projection.js';

/** The internal admission call made between loading actions and declaring healthy. */
export const MEMORY_DESCRIBE_METHOD = 'memory.describe';

/** The single typed business entry point. */
export const MEMORY_DISPATCH_METHOD = 'memory.dispatch';

function memoryDescriptor({ profileOwnerActionReady, tasteReady, tasteViewReady, projectReady, diaryReady, messageSearchReady, distillationReady, globalRebuildReady, reflectionLedgerOperations, observatoryReady, recallPageReady, recallLifecycleReady, recallTrajectoryReady,
  cueBatchReady, cueToolsReady, cuePreparationReady, cueInvocationReady, peopleReadReady, peopleOwnerReady, peopleListReady, peopleSourceReady, peopleSubjectReady, curationReady, queryReplayReady, libraryReadReady, pageDocumentReady, pageDocumentReadReady, peopleOwnerMutationsReady, peopleBrowserOwnerActionsReady, peopleRedactionReady, peopleDeferredReadReady, peopleDeferredActionReady, eventCorrectionReady, eventCorrectionCaptureReady, eventOwnerActionReady, tasteProposalReady, tasteProposalWriteReady, tasteProposalCaptureReady, entityProposalReady, entityProposalCaptureReady, profileProposalReady, profileProposalCaptureReady, publishedSourceReady, approvalReadReady, navigationSourceReady, searchAnswerReadReady, searchAnswerPublicationReady, threadOverviewReady, peopleForgetReady, peopleProposalWriteReady, ownedPeopleProposalsReady, peopleDeferWriteReady, peopleAbstainReady }: {
  tasteReady: boolean;
  tasteViewReady: boolean;
  projectReady: boolean;
  diaryReady: boolean;
  messageSearchReady: boolean;
  distillationReady: boolean;
  globalRebuildReady: boolean;
  reflectionLedgerOperations?: readonly string[];
  observatoryReady: boolean;
  cueBatchReady: boolean;
  cueToolsReady: boolean;
  cuePreparationReady: boolean;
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
  pageDocumentReadReady: boolean;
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
  profileOwnerActionReady: boolean;
  publishedSourceReady: boolean;
  approvalReadReady: boolean;
  navigationSourceReady: boolean;
  searchAnswerReadReady: boolean;
  searchAnswerPublicationReady: boolean;
  threadOverviewReady: boolean;
  peopleForgetReady: boolean;
  peopleProposalWriteReady: boolean;
  ownedPeopleProposalsReady: boolean;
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
      ...(libraryReadReady ? [...libraryReadOperations, 'search.evidence', 'search.evidence_coverage'] : []),
      ...(pageDocumentReady ? ['library.page_search_documents'] : []),
      ...(pageDocumentReadReady ? ['library.search_document'] : []),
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
      ...(reflectionLedgerOperations ?? []),
      ...(curationReady ? ['curation.config.get', 'curation.config.set', 'curation.status'] : []),
      ...(peopleReadReady ? ['people.recall', 'people.drill'] : []),
      ...(peopleReadReady || ownedPeopleProposalsReady ? ['people.proposal.status'] : []),
      ...(ownedPeopleProposalsReady ? ['people.proposal.decide', 'people.disposition.episodes', 'people.recall_display'] : []),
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
      'recall.tool_usage',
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
      ...(cueToolsReady ? ['cue.drill', 'cue.outcome'] : []),
      ...(cuePreparationReady ? ['cue.prepare'] : []),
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
      ...(entityProposalReady ? ['entity.proposal.decide', 'entity.proposals.by_target', 'entity.proposals.match'] : []),
      ...(entityProposalCaptureReady ? ['entity.propose'] : []),
      ...(profileProposalReady ? ['profile.proposal.get', 'profile.proposal.decide', 'profile.proposals.by_target'] : []),
      ...(profileProposalCaptureReady ? ['profile.propose'] : []),
      ...(profileOwnerActionReady ? [PROFILE_OWNER_ACTION_OPERATION] : []),
      ...(publishedSourceReady ? ['evidence.published_source'] : []),
      ...(approvalReadReady ? ['approvals.read'] : []),
      ...(navigationSourceReady ? ['search.navigation_source'] : []),
      ...(searchAnswerReadReady ? ['search.answer.read'] : []),
      ...(searchAnswerPublicationReady ? ['search.answer.publication'] : []),
      ...(threadOverviewReady ? ['cue.thread_overview.read'] : []),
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

function requireMemoryPorts(host: ModulePluginHostShape): MemoryHostPorts & Pick<ModulePluginHostShape, 'dataPath' | 'messaging' | 'threads' | 'members' | 'memberRuns' | 'managedThreads' | 'documentEncoder' | 'schedules'> {
  const ports = host as ModulePluginHostShape & {
    memoryDatabase?: Partial<MemoryHostPorts['memoryDatabase']>;
    memoryData?: Partial<MemoryHostPorts['memoryData']>;
    memoryEmbedding?: Partial<MemoryHostPorts['memoryEmbedding']>;
    memorySource?: Partial<MemoryHostPorts['memorySource']>;
  };
  for (const [name, methods] of [
    ['memorySource', ['caller', 'assertCurrent', 'canReadThread', 'readMessage', 'currentTrigger']],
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
  if (
    memoryDatabase?.storageFormat !== MEMORY_STORAGE_FORMAT ||
    (!isAbsolute(memoryDatabase.canonicalPath ?? '') &&
      !(memoryDatabase.installPrivateSqlite && memoryDatabase.canonicalPath === ':memory:'))
  ) {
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

async function activate(ports: ReturnType<typeof requireMemoryPorts>) {
  const startupAt = new Date().toISOString();
  const { memorySource } = ports;
  const configuration = ports.memoryData;
  const peopleOwnerId = configuration.projectIndex?.ownerUserId ?? configuration.diaryOwnerUserId ?? configuration.tasteOwnerUserId;
  const reconcileLibraryCatalog = ports.memoryDatabase.legacyLibraryWritersRetired === true;
  const storage = await openMemoryStorage(ports, ports.dataPath, { reconcileLibraryCatalog });
  const memoryData = storage.data;
  const kv = await createOwnedThreadKv(
    storage, memorySource, ports.threads, peopleOwnerId,
    ports.memoryDatabase.installPrivateSqlite ? ports.dataPath : undefined,
  ).catch(async (error: unknown) => {
    await storage.close();
    throw error;
  });
  const recallHistory = ports.memoryDatabase.installPrivateSqlite && memoryData.projectIndex
    ? threadRecallHistory(ports.threads) : undefined;
  if (ports.memoryDatabase.installPrivateSqlite && memoryData.projectIndex) {
    initializeThreadRecallCheckpoint(storage.db);
  }
  const recallShadow = createRecallShadowStore();
  const queryEmbedding = ports.memoryEmbedding && (
    ports.memoryDatabase.installPrivateSqlite
      ? createOwnedIndexQueryEmbedding(storage.db, ports.memoryEmbedding)
      : ports.memoryEmbedding
  );
  const profileRepository = new FileProfileRepository({ dataDir: memoryData.dataDir });
  const openingProfile = createProfileOpeningProjection(profileRepository, ports.members);
  const { memberRuns, managedThreads, documentEncoder } = ports;
  const channel = { channel: 'operations' };
  const curationSource = memberRuns && managedThreads && documentEncoder && ports.threads?.history && peopleOwnerId && {
    ...curationMemberRuns(memberRuns, async (catId) => {
      const { fragments } = await openingProfile.project(peopleOwnerId, catId, memorySource.assertCurrent);
      return {
        capsule: profileRepository.readCapsule(peopleOwnerId)?.content ?? null,
        pointers: fragments.find(({ id }) => id === 'profile-read-pointers')?.text,
      };
    }),
    ...createCurationHistory(ports.threads, peopleOwnerId),
    operationsThread: ({ ensure }: { ensure: boolean }) => ensure ? managedThreads.ensure(channel) : managedThreads.get(channel),
    async publishAttempt({ attemptId, content }: { attemptId: string; content: string }) {
      await managedThreads.publishScheduledNotice({ ...channel, idempotencyKey: attemptId, content });
    },
    encodeCurationDocument: ({ text }: { text: string }) => documentEncoder.encode({ text }),
    isCurationEmbeddingCurrent: ({ bindingId }: { bindingId: string }) => documentEncoder.isCurrent({ bindingId }),
  };
  const seeds = memoryData.entitySeeds;
  if (seeds?.length) {
    const registry = new EntityRegistryStore(storage.db);
    await storage.runWrite(() => storage.db.transaction(() => {
      // An owner-approved entity always takes precedence over startup seed data.
      const eligible = seeds.filter((seed) =>
        !registry.get(seed.entityId)?.provenance.some(({ source }) => source === 'proposal'));
      if (eligible.length) registry.upsert(eligible, { source: 'seed-sync' });
    }).immediate()).catch(async (error: unknown) => {
      await storage.close();
      throw error;
    });
  }
  const deferredDelivery = managedThreads?.listScheduledMemberCandidates &&
    managedThreads.prepareScheduledMemberDelivery && managedThreads.deliverScheduledMember
    ? {
        listScheduledMemberCandidates: managedThreads.listScheduledMemberCandidates.bind(managedThreads),
        prepareScheduledMemberDelivery: managedThreads.prepareScheduledMemberDelivery.bind(managedThreads),
        deliverScheduledMember: managedThreads.deliverScheduledMember.bind(managedThreads),
      }
    : undefined;
  const peopleProposals = ports.memoryDatabase.installPrivateSqlite && ports.messaging && ports.threads
    ? await openWorkerPeopleProposals(ports.dataPath, storage.db, { messaging: ports.messaging, threads: ports.threads })
      .catch(async (error: unknown) => { await storage.close(); throw error; })
    : undefined;
  if (peopleProposals) await peopleProposals.importHistorical().catch(async (error: unknown) => {
    await peopleProposals.close();
    await storage.close();
    throw error;
  });
  const recallMetrics = new RecallMetricsReader(storage.db.name);
  const { admitMessageSearch, projectMessageSearchCandidates, assertCurrent,
    admitRecallLifecycle, admitRecallTrajectory, isOwnedRecallTrajectoryInvocation, readRecallTrajectoryDecisionFacts, admitCueInvocation, caller } = memorySource;
  const tasteRepository = memoryData.tasteProjectRoot &&
    new FileTasteRepository(memoryData.tasteProjectRoot, memoryData.tastePrivateRoot);
  const tasteOwner = memoryData.tasteOwnerUserId;
  const bindInvocation = ports.threads?.invocationBinding?.bind(ports.threads);
  const observatory = tasteRepository && tasteOwner && bindInvocation &&
    createTasteObservatory(storage.db, tasteRepository, tasteOwner, {
      resolveRecallInvocation: ({ invocationId }) => bindInvocation(invocationId),
      isRecallThreadOwned: async ({ threadId }) => (await ports.threads.get(threadId))?.createdBy === tasteOwner,
      assertCurrent, caller,
    });
  const ownedMessageSearch = createOwnedMessageSearchSource(ports.threads, memoryData.projectIndex?.ownerUserId);
  const legacyMessageSearch = admitMessageSearch && projectMessageSearchCandidates
    ? { admitMessageSearch, projectMessageSearchCandidates, assertCurrent }
    : undefined;
  const messageSearch = ownedMessageSearch ?? (legacyMessageSearch ? () => legacyMessageSearch : undefined);
  const personCue = peopleProposals?.createEntityCueSource(memorySource.assertCurrent.bind(memorySource));
  const navigationSource = createTimelineNavigationSource(ports.threads);
  const matter = createMatterService(storage, memorySource);
  const reflectionLedger = createReflectionLedger(
    storage,
    memorySource,
    ports.memoryDatabase.installPrivateSqlite ? memoryData.diaryOwnerUserId : undefined,
  );
  const publishGovernance = ports.memoryDatabase.installPrivateSqlite ? await createPublishGovernance(storage) : undefined;
  const { globalDbPath, globalKnowledge } = memoryData;
  const startupOwner = memoryData.projectIndex?.ownerUserId ?? memoryData.tasteOwnerUserId ??
    memoryData.diaryOwnerUserId ?? globalKnowledge?.ownerUserId;
  const overviewOwner = startupOwner;
  const overviewRepository = overviewOwner && ports.threads?.history && createThreadOverviewRepository(
    storage.db, overviewOwner, createThreadOverviewSources({
      get: ports.threads.get.bind(ports.threads),
      list: ports.threads.list.bind(ports.threads),
      readMessages: ports.threads.readMessages.bind(ports.threads),
      history: ports.threads.history.bind(ports.threads),
    }, overviewOwner),
  );
  const overviewRead = overviewOwner && overviewRepository
    ? createOwnedThreadOverviewRead(overviewRepository, overviewOwner) : undefined;
  const profileMembers = ports.members;
  const cueTools = await createCueTools(storage, { ...ports, memoryData }, matter, {
    useSdkPreparation: true,
    personCue,
    readOverviewCue: overviewOwner && overviewRepository
      ? createThreadOverviewCueRead(overviewRepository, overviewOwner) : undefined,
    readProfileCue: ports.memoryDatabase.installPrivateSqlite && profileMembers
      ? (coordinate) => readRelationshipOpeningCue(profileRepository, profileMembers, coordinate) : undefined,
  });
  const entityNudgeHooks = createEntityNudgeHooks(storage, memorySource, cueTools?.entityCue);
  const tastePresentation = cueTools?.tastePresentation;
  const libraryCatalog = memoryData.projectIndex && createOwnedLibraryCatalog(storage, {
    projectDisplayName: memoryData.projectIndex.displayName ?? 'Clowder AI Project',
    legacyGlobalDbPath: ports.memoryData.globalDbPath,
  });
  const markersDirectory = memoryData.projectIndex && join(
    ports.memoryDatabase.installPrivateSqlite ? memoryData.dataDir : memoryData.projectIndex.docsRoot, 'markers',
  );
  const libraryRead = libraryCatalog && markersDirectory && createLibraryRead(libraryCatalog, markersDirectory, {
    db: storage.db, embedding: queryEmbedding, threads: ports.threads,
  });
  const evidenceSearch = libraryCatalog && libraryRead && memoryData.projectIndex && createOwnedEvidenceSearch({
    catalog: libraryCatalog, db: storage.db, embedding: queryEmbedding, threads: ports.threads,
    projectRoot: memoryData.projectIndex.publishedRoot ?? memoryData.projectIndex.homeProjectPath,
    shadowStore: recallShadow,
  });
  const queryReplay = evidenceSearch && libraryCatalog && createOwnedQueryReplay(storage.db, libraryCatalog, evidenceSearch);
  const continuityRecall = evidenceSearch && memoryData.projectIndex ? createContinuityRecall(
    memoryData.projectIndex.ownerUserId, ports.threads, evidenceSearch.continuityReferences, ports.messaging,
  ) : undefined;
  const curation = curationSource && peopleOwnerId && createCurationRuntime({
    storage, source: curationSource, owner: peopleOwnerId, assertCurrent,
    legacyProjectRoot: memoryData.projectIndex?.homeProjectPath,
  });
  const peopleOwnerReads = peopleProposals && peopleOwnerId
    ? await peopleProposals.createOwnerReads(storage, memorySource, peopleOwnerId)
    : undefined;
  const peopleReads = ports.memoryPeopleRead && await createPeopleReads(storage, memorySource, ports.memoryPeopleRead, peopleOwnerId);
  const privatePeopleCallbackReads = peopleProposals && await peopleProposals.createCallbackReads(storage, memorySource);
  const privatePeopleCallbackMutations = peopleProposals?.createCallbackMutations();
  const privatePeopleCallbackRedaction = peopleProposals?.createCallbackRedaction(memorySource);
  const privatePeopleBrowserOwnerAction = peopleProposals && peopleOwnerId &&
    peopleProposals.createOwnerActions(memorySource, peopleOwnerId);
  const privatePersonForget = peopleProposals?.createPersonForget(memorySource, peopleOwnerId);
  const privateProposalForget = peopleProposals?.createProposalForget(memorySource, peopleOwnerId);
  const privatePeopleEpisodes = peopleProposals?.createDispositionEpisodes(memorySource);
  const privatePeopleRecallDisplay = peopleProposals?.createRecallDisplay(memorySource);
  const peopleBrowserOwnerAction = ports.memoryPeopleBrowserOwnerActions && peopleOwnerId &&
    createPeopleBrowserOwnerAction(memorySource, ports.memoryPeopleBrowserOwnerActions, peopleOwnerId, ports.memoryPeopleRead);
  const peopleRegistry = ports.memoryPeopleRead && (ports.memoryPeopleSubject || ports.memoryPeopleDeferredCapture)
    ? new EntityRegistryStore(storage.db) : undefined;
  const peopleSubject = peopleRegistry && ports.memoryPeopleRead && ports.memoryPeopleSubject &&
    createPeopleSubjectResolver(peopleRegistry, memorySource, ports.memoryPeopleRead, ports.memoryPeopleSubject);
  const entity = createEntityDispatch(storage, memorySource, { userId: peopleOwnerId, messaging: ports.messaging, legacyActionExportRoot: ports.dataPath });
  const entityProposals = ports.messaging && openWorkerEntityProposals(storage, ports.messaging);
  if (entityProposals && ports.dataPath) await entityProposals.importHistorical(ports.dataPath);
  const preparePeopleFeedback = peopleProposals && peopleOwnerId &&
    peopleProposals.createFeedbackContext(peopleOwnerId);
  const readEntityProposals = entityProposals && createWorkerEntityProposalRead(storage.db);
  const taste = memoryData.tasteProjectRoot && createTasteDispatch(storage.db, memoryData.tasteProjectRoot, memorySource, memoryData.tastePrivateRoot);
  if (startupOwner) {
    openingProfile.refresh(startupOwner);
    await openingProfile.primeMembers();
  }
  const relationshipOpening = cueTools?.profileOpeningHandles && startupOwner && profileMembers && ports.threads && ports.messaging
    ? createProfileRelationshipOpening(storage, profileRepository, startupOwner, {
        members: profileMembers, threads: ports.threads, messaging: ports.messaging,
      }, cueTools.profileOpeningHandles)
    : undefined;
  const overviewOpening = overviewOwner && overviewRepository && cueTools?.overviewHandles && ports.threads?.history
    ? createThreadOverviewOpening(storage, overviewOwner, ports.threads, overviewRepository, cueTools.overviewHandles,
        curation ? curation.enabled : () => process.env.F102_ABSTRACTIVE === 'on')
    : undefined;
  const proactiveNudges = peopleProposals && entityProposals && ports.messaging?.readOwnerMessageWindow
    ? await createProactiveMemoryNudges(storage, ports.messaging.readOwnerMessageWindow.bind(ports.messaging),
        peopleProposals.createRecurrenceRegistry())
    : undefined;
  const turnHooks = peopleProposals || tastePresentation || relationshipOpening || overviewOpening || proactiveNudges
    ? createAsrPersonMemoryPresentation(
        memorySource, undefined, entityNudgeHooks, peopleProposals?.asrPresentation, tastePresentation,
        relationshipOpening, overviewOpening, proactiveNudges,
      )
    : entityNudgeHooks;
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
  const libraryVectorBackfill = libraryCatalog && documentEncoder && ports.memoryDatabase.installPrivateSqlite &&
    createLibraryVectorBackfill(storage, libraryCatalog, documentEncoder);
  const libraryWrite = libraryCatalog && ports.memoryDatabase.installPrivateSqlite && ports.dataPath &&
    createLibraryWrite(libraryCatalog, storage.runWrite, async (collectionId, force, current) => {
      if (collectionId === 'project:cat-cafe') return rebuildOwnedProject?.(force, current);
      if (!globalRebuild) return undefined;
      await current();
      const result = await globalRebuild({ operation: INDEX_GLOBAL_REBUILD, input: {} });
      return collectionId === 'domain:personal-memory'
        ? { docsIndexed: result.privacyAudit.reLayeredPrivate, docsSkipped: 0 }
        : result;
    }, libraryVectorBackfill ? ports.schedules : undefined, (root, current) => {
      if (!documents) throw new Error('project_index_not_available');
      return documents.excludeLibrarySourceRoot(root, current);
    });
  const diary = memoryData.diaryOwnerUserId && createDiaryProjection(storage, memorySource, memoryData.dataDir, memoryData.diaryOwnerUserId);
  const profile = new ProfileMemoryLifecycleStore({
    db: storage.db,
    repository: profileRepository,
  });
  const profileProposalDatabase = ports.memoryDatabase.installPrivateSqlite && ports.dataPath
    ? await openWorkerProfileProposals(ports.dataPath).catch(async (error: unknown) => {
        await storage.close();
        throw error;
      })
    : undefined;
  const profileProposals = profileProposalDatabase?.store;
  const refreshProfileIndex = profileProposals && memoryData.projectIndex &&
    createOwnedProfileIndexRefresh(storage, memoryData.projectIndex.ownerUserId);
  const serializeProfileTarget = createProfileTargetSerializer();
  const profileProposalDecisions = profileProposals && createOwnedProfileProposalDecisions(
    profileProposals, profileRepository, storage, ports.members, openingProfile.refresh, refreshProfileIndex, serializeProfileTarget,
  );
  const profileOwnerAction = profileProposals && startupOwner && createProfileOwnerAction(profile, storage, memorySource, {
    owner: startupOwner,
    serializeTarget: serializeProfileTarget,
    refreshCapsule: openingProfile.refresh,
    refreshIndex: refreshProfileIndex ?? (async () => 'skipped' as const),
  });
  const captureProfileProposal = profileProposals && ports.messaging && ports.threads &&
    createOwnedProfileProposalCapture(profile, profileProposals, {
      messaging: ports.messaging,
      threads: ports.threads,
      members: ports.members,
    });
  const search = new SearchOperations(storage.db, queryEmbedding, () => memorySource.assertCurrent());
  const perspectiveFederation = libraryCatalog && memoryData.projectIndex && createOwnedPerspectiveFederation({
    catalog: libraryCatalog, db: storage.db, search, embedding: queryEmbedding, threads: ports.threads,
    owner: memoryData.projectIndex.ownerUserId, assertCurrent,
  });
  const pageDocumentRead = libraryCatalog && memoryData.projectIndex &&
    createOwnedPageDocumentRead(libraryCatalog, memoryData.projectIndex.ownerUserId);
  const pageDocuments = ports.memoryPageDocuments && memoryData.projectIndex &&
    createMemoryPageDocuments(ports.memoryPageDocuments, search, memorySource, memoryData.projectIndex.ownerUserId);
  const cueInvocation = ports.memoryCueInvocation && createCueInvocation(storage, memorySource, ports.memoryCueInvocation);
  const projectIndexClaims = new Set<string>();
  const projectThreadSource = memoryData.projectIndex && ports.threads &&
    createOwnedThreadIndexSource(ports.threads, memoryData.projectIndex.ownerUserId);
  const queueProjectVectors =
    libraryVectorBackfill && libraryCatalog ? () => libraryCatalog.queueProjectVectorRebuild() : undefined;
  const librarySourceRoots = libraryCatalog?.projectChildCollectionRoots();
  const documents = memoryData.projectIndex && new ProjectDocumentIndex(
    storage,
    {
      ...memoryData.projectIndex,
      librarySourceRoots,
      listExcludedThreadIds: projectThreadSource?.excludedThreadIds,
    },
    queueProjectVectors,
  );
  const archiveBackfill = ports.threads && createOwnedThreadArchiveBackfill(storage, ports.threads);
  const ownedThreadRefresh = projectThreadSource &&
    (!memoryData.projectIndex?.transcriptDataDir || archiveBackfill) &&
    createOwnedThreadIndexRefresh(storage, projectThreadSource, archiveBackfill);
  const threadIndexQueue = ports.memoryDatabase.installPrivateSqlite && ownedThreadRefresh
    ? createThreadIndexQueue(storage, ownedThreadRefresh, queueProjectVectors)
    : undefined;
  const rebuildOwnedProject = documents && ownedThreadRefresh
    ? async (
        force: boolean,
        current: () => Promise<void>,
        progress?: { report: (phase: string, percent: number) => Promise<void>; signal: AbortSignal },
      ) => {
        const indexedDocuments = await documents.rebuild(force, current);
        await progress?.report('thread-summaries', 40);
        const indexedThreads = await ownedThreadRefresh({
          force,
          assertCurrent: current,
          signal: progress?.signal,
          onArchiveScan: progress && (() => progress.report('transcript-backfill', 62)),
        });
        return {
          docsIndexed: indexedDocuments.docsIndexed + indexedThreads.docsIndexed,
          docsSkipped: indexedDocuments.docsSkipped + indexedThreads.docsSkipped,
        };
      }
    : undefined;
  const evidenceRebuild = ports.memoryDatabase.installPrivateSqlite && libraryCatalog && rebuildOwnedProject && ports.schedules &&
    createEvidenceRebuild(storage, libraryCatalog.ownerUserId, ports.schedules, async (current, report, signal) => {
      const result = await libraryCatalog.runProjectRebuild(() => rebuildOwnedProject(true, current, { report, signal }));
      if (queueProjectVectors) await storage.runWrite(async () => {
        await current();
        queueProjectVectors();
      });
      return result;
    });
  const expedition = libraryCatalog && rebuildOwnedProject && createProjectBootstrap({
    storage,
    activeClaims: projectIndexClaims,
    catalog: libraryCatalog,
    rebuildHome: (current) => rebuildOwnedProject(false, current),
    schedules: libraryVectorBackfill ? ports.schedules : undefined,
  });
  const knowledge = documents && memoryData.projectIndex && libraryCatalog && markersDirectory && createKnowledgeFeed(
    storage.db,
    { docsRoot: memoryData.projectIndex.docsRoot, markersDirectory, ownerUserId: memoryData.projectIndex.ownerUserId, catalog: libraryCatalog },
    (paths, assertCurrent) => documents.update(paths, assertCurrent),
    storage.runWrite,
  );
  const tasteWriter = memoryData.tasteProjectRoot && createTasteWriteDispatch(
    storage, memoryData.tasteProjectRoot, memorySource, {
      publisherName: memoryData.tastePublisherName,
      privateRoot: memoryData.tastePrivateRoot,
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
  const eventUsage = createEventCorrectionDispatcher(storage, memorySource);
  const eventCorrections = ports.dataPath && ports.messaging && ports.threads
    ? await openWorkerEventCorrections(storage, ports.messaging, { dataPath: ports.dataPath, threads: ports.threads })
    : undefined;
  const eventSource = ports.memoryEventPage ?? (ports.threads && ports.messaging
    ? createEventOwnerSource(memorySource, { threads: ports.threads, messaging: ports.messaging, members: ports.members })
    : undefined);
  const eventPage = await createEventPageDispatcher(storage, memorySource, eventSource, eventCorrections);
  const eventOwnerAction = startupOwner && eventSource
    ? createEventOwnerActionDispatcher(storage, memorySource, eventSource, startupOwner)
    : undefined;
  const tasteProposals = ports.dataPath && ports.messaging && await openWorkerTasteProposals(ports, {
    write: tasteWriter ? tasteWriter.writeProposal : undefined,
    getIndexProjection: documents ? () => documents.getPublishedStatus() : undefined,
    reader: memoryData.tasteProjectRoot && memoryData.tasteOwnerUserId
      ? new TasteMemoryReader(new FileTasteRepository(memoryData.tasteProjectRoot, memoryData.tastePrivateRoot), memoryData.tasteOwnerUserId, {
        lifecycle: new TasteMemoryLifecycleStore(storage.db),
      })
      : undefined,
  });
  const cueSourceDisplay = ports.threads?.invocationBinding && ports.threads.history &&
    createCueSourceDisplayDispatch({
      episodes: new MemoryCueEpisodeStore(storage.db),
      events: storage.events,
      evidence: createEvidenceCueAvailability(storage.db, documents ? (input) => documents.readCue(input) : undefined),
      profile: overviewOwner ? { ownerUserId: overviewOwner, repository: profileRepository } : undefined,
      matter,
      overview: overviewOwner && overviewRepository ? { ownerUserId: overviewOwner, read: overviewRepository.read } : undefined,
      source: memorySource,
      threads: {
        invocationBinding: ports.threads.invocationBinding.bind(ports.threads),
        history: ports.threads.history.bind(ports.threads),
      },
    });
  const legacyRecallPage = ports.memoryRecallPage;
  const recallOwner = memoryData.projectIndex?.ownerUserId;
  const archiveReflection = startupOwner && ports.threads ? createSessionArchiveReflection(storage, ports.threads, startupOwner) : undefined;
  const lifecycleSource = (recallOwner && ports.threads &&
    createOwnedRecallLifecycleSource(recallOwner, memorySource, ports.threads))
    || (admitRecallLifecycle ? { admitRecallLifecycle, assertCurrent } : undefined);
  const trajectorySource = (recallOwner && ports.threads && ports.messaging &&
    createOwnedRecallTrajectorySource(recallOwner, memorySource, ports.threads, ports.messaging))
    || (admitRecallTrajectory && isOwnedRecallTrajectoryInvocation && readRecallTrajectoryDecisionFacts
      ? { admitRecallTrajectory, isOwnedRecallTrajectoryInvocation, readRecallTrajectoryDecisionFacts, assertCurrent }
      : undefined);
  const privateRecallPeople = peopleProposals && recallOwner
    ? peopleProposals.createRecallRead(recallOwner, memorySource)
    : undefined;
  const recallPeople = privateRecallPeople ?? ports.memoryPeopleRead;
  const recallTaste = tasteRepository && tasteOwner
    ? { owner: tasteOwner, repository: tasteRepository, lifecycle: new TasteMemoryLifecycleStore(storage.db) }
    : undefined;
  const createOwnedRecall = (
    owner: string,
    people: typeof recallPeople,
    readConversationMessage?: typeof memorySource.readMessage,
    signal?: AbortSignal,
  ) => ports.threads?.invocationBinding && ports.messaging &&
    (legacyRecallPage || ports.messaging.readPublished)
    ? createOwnedRecallPageSource({
        db: storage.db,
        owner,
        source: memorySource,
        threads: ports.threads,
        messaging: ports.messaging,
        members: ports.members,
        profile,
        events: storage.events,
        people,
        taste: owner === tasteOwner ? recallTaste : undefined,
        tasteProposals: owner === tasteOwner && tasteProposals ? tasteProposals.browse : undefined,
        matter,
        readConversationMessage,
        readThreadOverview: overviewRepository && owner === overviewOwner
          ? (threadId) => overviewRepository.read(threadId, signal ?? AbortSignal.timeout(5000)) : undefined,
      })
    : undefined;
  const ownedRecall = recallOwner ? createOwnedRecall(recallOwner, recallPeople) : undefined;
  const memoryRecallPage = legacyRecallPage ?? ownedRecall?.port;
  const recallSource = legacyRecallPage
    ? memorySource
    : { ...memorySource, admitCueInvocation: ownedRecall?.admitCueInvocation };
  const recallOwnerView = legacyRecallPage
    ? (owner: string): ReturnType<typeof createRecallCueSourceView> => {
        const fallback = createRecallCueSourceView({
          owner, native: legacyRecallPage, profile, events: storage.events, people: recallPeople, taste: recallTaste,
        });
        const privateOwnerView = ownedRecall?.createOwnerView(owner);
        return async (threadId, cue, invocationId) => {
          if (privateRecallPeople && cue.resolverFamily === 'person_entity') {
            return await privateOwnerView?.(threadId, cue, invocationId) ?? {
              kind: 'person_entity', href: null, titleStatus: 'unavailable',
            };
          }
          return await ownedRecall?.tryReadTaste(owner, threadId, cue, invocationId) ?? fallback(threadId, cue, invocationId);
        };
      }
    : ownedRecall?.createOwnerView;
  const tasteView = tasteProposals && ports.threads && tasteRepository && tasteOwner &&
    createTasteViewDispatch({
      owner: tasteOwner,
      repository: tasteRepository,
      lifecycle: new TasteMemoryLifecycleStore(storage.db),
      source: memorySource,
      conversation: ports,
      proposals: tasteProposals.browse,
      ...(observatory ? { readObservatory: (includePrivate: boolean) =>
        observatory.read({ includePrivate, includeDimensionHints: true }) } : {}),
    });
  const tasteCueDisplay = recallTaste && ports.messaging && createTasteCueDisplayDispatch({
    taste: recallTaste,
    source: memorySource,
    approved: tasteProposals ? tasteProposals.browse.approved : undefined,
    messaging: ports.messaging,
  });
  const approvalRead = (ports.memoryApprovalSource || tasteProposals || entityProposals || eventCorrections || peopleProposals || profileProposals) &&
    createMemoryApprovalRead(storage, memorySource, ports.memoryApprovalSource, {
      F221: tasteProposals || undefined,
      F260: entityProposals || undefined,
      F276: peopleProposals,
      F321: eventCorrections,
      F231: profileProposals,
    });
  const messaging = ports.messaging;
  const searchAnswerRead = messaging?.readPublished && {
    get: messaging.get,
    readPublished: messaging.readPublished,
    beginPublishedSnapshot: messaging.beginPublishedSnapshot,
    finishPublishedSnapshot: messaging.finishPublishedSnapshot,
  };
  const searchAnswerPublication = searchAnswerRead && messaging?.appendRichAttachment && {
    ...searchAnswerRead,
    appendRichAttachment: messaging.appendRichAttachment,
  };
  const descriptor = memoryDescriptor({
    tasteReady: Boolean(taste), tasteViewReady: Boolean(tasteView), projectReady: Boolean(documents), diaryReady: Boolean(diary),
    eventCorrectionReady: Boolean(eventCorrections),
    eventCorrectionCaptureReady: Boolean(eventCorrections),
    eventOwnerActionReady: Boolean(eventOwnerAction), tasteProposalReady: Boolean(tasteProposals),
    tasteProposalWriteReady: Boolean(tasteProposals && tasteWriter),
    tasteProposalCaptureReady: Boolean(tasteProposals),
    entityProposalReady: Boolean(entityProposals),
    entityProposalCaptureReady: Boolean(entityProposals),
    profileProposalReady: Boolean(profileProposalDecisions),
    profileProposalCaptureReady: Boolean(captureProfileProposal),
    profileOwnerActionReady: Boolean(profileOwnerAction),
    publishedSourceReady: Boolean(documents && memoryData.projectIndex?.publishedRoot),
    approvalReadReady: Boolean(approvalRead),
    navigationSourceReady: Boolean(navigationSource),
    searchAnswerReadReady: Boolean(searchAnswerRead),
    searchAnswerPublicationReady: Boolean(searchAnswerPublication),
    threadOverviewReady: Boolean(overviewRead),
    peopleForgetReady: Boolean(privatePersonForget || (ports.memoryPeopleProposalForgetRead && ports.memoryPeopleProposalForgetWrite && ports.memoryPeoplePersonForget)),
    peopleProposalWriteReady: Boolean(peopleProposals || (ports.memoryPeopleRead?.readProposalMessage && ports.memoryPeopleWrite?.changePublication && ports.memoryPeoplePublication)),
    ownedPeopleProposalsReady: Boolean(peopleProposals),
    peopleDeferWriteReady: Boolean(peopleProposals || (peopleRegistry && ports.memoryPeopleRead?.readProposalMessage && ports.memoryPeopleDeferredCapture?.bindDeferredCaptureReentry && ports.memoryPeopleDeferredCapture.rearmDeferredCapture && ports.memoryPeopleOpportunity)),
    peopleAbstainReady: Boolean(peopleProposals || ports.memoryPeopleOpportunity),
    messageSearchReady: Boolean(messageSearch), distillationReady: Boolean(distillation),
    globalRebuildReady: Boolean(globalRebuild), observatoryReady: Boolean(observatory),
    reflectionLedgerOperations: reflectionLedger?.operations,
    cueBatchReady: Boolean(admitCueInvocation), cueToolsReady: Boolean(cueTools), cuePreparationReady: Boolean(cueTools?.preparationReady), peopleReadReady: Boolean(privatePeopleCallbackReads || peopleReads),
    cueInvocationReady: Boolean(cueInvocation),
    recallPageReady: Boolean(recallSource.admitCueInvocation && recallOwner && memoryRecallPage),
    recallLifecycleReady: Boolean(lifecycleSource),
    recallTrajectoryReady: Boolean(trajectorySource),
    peopleOwnerReady: Boolean(peopleOwnerReads || (peopleReads && peopleOwnerId)),
    curationReady: Boolean(curation),
    queryReplayReady: Boolean(queryReplay),
    libraryReadReady: Boolean(libraryRead),
    pageDocumentReady: Boolean(pageDocuments),
    pageDocumentReadReady: Boolean(pageDocumentRead),
    peopleOwnerMutationsReady: Boolean(privatePeopleCallbackMutations || ports.memoryPeopleOwnerMutations),
    peopleBrowserOwnerActionsReady: Boolean(privatePeopleBrowserOwnerAction || peopleBrowserOwnerAction),
    peopleRedactionReady: Boolean(privatePeopleCallbackRedaction || ports.memoryPeopleRedaction),
    peopleDeferredReadReady: Boolean(peopleProposals || (ports.memoryPeopleDeferredRead && ports.memoryPeopleRead)),
    peopleDeferredActionReady: Boolean(peopleProposals || ports.memoryPeopleDeferredActions ||
      (ports.memoryPeopleOpportunity?.bindDeferredDispose && ports.memoryPeopleOpportunity.applyDeferredDispose)),
    peopleSubjectReady: Boolean(peopleSubject),
    peopleListReady: Boolean(peopleOwnerReads || (peopleReads && peopleOwnerId && ports.memoryPeopleRead?.scanPeople)),
    peopleSourceReady: Boolean(peopleOwnerReads || (peopleReads && peopleOwnerId && ports.memoryPeopleRead?.readOwnerMessage)),
  });
  const startup = new AbortController();
  const currentStartup = async () => startup.signal.throwIfAborted();
  const reconcileLibrary = async () => {
    if (!reconcileLibraryCatalog || !libraryCatalog) return;
    if (documents && librarySourceRoots?.length) await documents.reconcileLibrarySources(currentStartup);
    for (const collectionId of libraryCatalog.externalAutoRebuildIds()) {
      await yieldToStartup(undefined, { signal: startup.signal });
      await libraryCatalog.rebuildOwnedCollection(
        libraryCatalog.ownerUserId, collectionId, false, currentStartup,
        Boolean(libraryVectorBackfill && ports.schedules), storage.runWrite,
      ).catch((error: unknown) => {
        if (!startup.signal.aborted) console.warn('[memory] External Library startup rebuild failed', { collectionId, error });
      });
    }
  };
  const startupWork = (async () => {
    await yieldToStartup(undefined, { signal: startup.signal });
    await Promise.allSettled([
      recallHistory && reconcileOwnedThreadRecalls(
        storage, recallHistory.inspect, startup.signal, recallHistory.batch, startupAt,
      ).catch((error: unknown) => {
        if (!startup.signal.aborted) console.warn('[memory] Historical recall reconciliation failed', { error });
      }),
      reconcileLibrary().catch((error: unknown) => {
        if (!startup.signal.aborted) console.warn('[memory] Library source reconciliation failed', { error });
      }),
    ]);
  })().catch((error: unknown) => {
    if (!startup.signal.aborted) console.warn('[memory] Startup maintenance failed', { error });
  });
  return {
    dispose: async () => {
      startup.abort();
      turnHooks.close();
      relationshipOpening?.close();
      overviewOpening?.close();
      proactiveNudges?.close();
      continuityRecall?.close();
      recallShadow.close();
      if (peopleProposals) await peopleProposals.close();
      await recallMetrics.close();
      if (tasteWriter) await tasteWriter.close();
      if (knowledge) await knowledge.close();
      if (observatory) await observatory.close();
      await startupWork;
      await documents?.close();
      if (tasteProposals) await tasteProposals.close();
      await profileProposalDatabase?.close();
      await storage.close();
      if (diary) diary.close();
      if (distillation) distillation.close();
      personalProjection?.close();
    },
    actions: {
      'memory.prepareContinuityPointer': (input: unknown, caller?: import('@clowder-ai/plugin-sdk').PluginActionContext) =>
        continuityRecall ? continuityRecall.handle(input as import('@clowder-ai/plugin-contract').TurnInitExecutionPayload, caller)
          : { fragments: [] },
      'memory.observeInvocation': async (input: unknown, caller?: import('@clowder-ai/plugin-sdk').PluginActionContext) => {
        const observed = input as import('@clowder-ai/plugin-contract').InvocationObservedPayload;
        await recordInvocationRecall(storage, observed, caller, continuityRecall?.observed(observed), recallShadow.lookup(observed));
        continuityRecall?.finish(observed);
        recallShadow.finish(observed);
      },
      'event.recordInput': async (input: unknown, caller?: import('@clowder-ai/plugin-sdk').PluginActionContext) => {
        const recorded = await storage.runWrite(() => recordEventAdmission(storage.events, input, caller));
        if (caller && caller.userId === memoryData.projectIndex?.ownerUserId)
          await threadIndexQueue?.mark(caller.threadId, caller.assertCurrent);
        return recorded;
      },
      'reflection.sessionSealed': (input: unknown, caller?: import('@clowder-ai/plugin-sdk').PluginActionContext) =>
        archiveReflection?.onSessionSealed(input, caller),
      'reflection.runDaily': (_input: unknown, context?: Partial<PluginScheduledActionContext>) =>
        context?.schedule?.contributionId === dailyReflectionSchedule && context.signal
          ? archiveReflection?.runDaily(context.schedule.timeZone, context.signal)
          : undefined,
      'memory.turnOpening': async (value: unknown, caller?: import('@clowder-ai/plugin-sdk').PluginActionContext) => {
        const turn = value as (TurnInitPayload & { phase?: string }) | null;
        if (!turn?.triggerMessage || turn.phase)
          return turnHooks.init(value, caller);
        const [result, feedback, relationship, matterOpening, overview, proactive] = await Promise.all([
          turnHooks.init(value, caller),
          turn.turnSignals?.lifecycleValidation || !preparePeopleFeedback ? undefined : preparePeopleFeedback(turn, caller).catch(() => []),
          caller ? relationshipOpening?.init(turn, caller).catch(() => undefined) : undefined,
          prepareMatterOpening(matter, turn, caller).catch(() => []),
          caller ? overviewOpening?.init(turn, caller).catch(() => undefined) : undefined,
          caller ? proactiveNudges?.init(turn, caller).catch(() => undefined) : undefined,
          caller && caller.userId === startupOwner && caller.userId === turn.ownerUserId &&
            caller.catId === turn.catId && caller.threadId === turn.threadId && caller.invocationId === turn.invocationId &&
            !turn.turnSignals?.lifecycleValidation
            ? openingProfile.refreshMember(caller.catId, () => caller.assertCurrent()).catch(() => undefined) : undefined,
        ]);
        if (!('fragments' in result) || (!feedback?.length && !relationship && !matterOpening.length && !overview && !proactive)) return result;
        const plans = [relationship?.presentationPlan, overview?.presentationPlan, result.presentationPlan, proactive?.presentationPlan]
          .filter((plan) => plan !== undefined);
        return {
          ...result,
          fragments: [...(relationship?.fragments ?? []), ...(overview?.fragments ?? []), ...result.fragments, ...(feedback ?? []), ...matterOpening, ...(proactive?.fragments ?? [])],
          ...(plans.length && { presentationPlan: {
            attemptRef: plans[0].attemptRef,
            offers: plans.flatMap((plan) => plan.offers),
            omitted: plans.flatMap((plan) => plan.omitted),
          } }),
        };
      },
      'memory.turnClosed': async (value: unknown, caller?: import('@clowder-ai/plugin-sdk').PluginActionContext) => {
        const settle = turnHooks.ended(value, caller);
        const ended = value as TurnEndedPayload | null;
        if (!ended || !caller || caller.invocationId !== ended.invocationId || caller.userId !== ended.ownerUserId ||
          caller.threadId !== ended.threadId || caller.catId !== ended.catId) {
          await settle;
          return;
        }
        relationshipOpening?.ended(ended, caller);
        overviewOpening?.ended(ended, caller);
        proactiveNudges?.ended(ended, caller);
        const observedOpening = caller.userId === startupOwner
          ? recordObservedProfileOpenings(storage, caller, ended.observedSessionFragments) : undefined;
        if (ended.status !== 'completed' || !ended.assistantMessageRef) {
          await Promise.all([settle, observedOpening]);
          return;
        }
        const queued = caller.userId === memoryData.projectIndex?.ownerUserId
          ? threadIndexQueue?.mark(caller.threadId, caller.assertCurrent)
          : undefined;
        await Promise.all([
          settle,
          observedOpening,
          queued,
          searchAnswerPublication && dispatchSearchAnswerPublication(storage, searchAnswerPublication, caller, {
            operation: 'search.answer.publication',
            input: { kind: 'publish_response', messageId: ended.assistantMessageRef },
          }, memoryData.tasteProjectRoot),
        ]);
      },
      'evidence.rebuildPending': async (_input: unknown, context?: Partial<PluginScheduledActionContext>) => {
        const signal = context?.signal;
        if (!evidenceRebuild || context?.schedule?.contributionId !== evidenceRebuildSchedule || !signal) return;
        const hasSource = await memorySource.assertCurrent().then(() => true, (error: unknown) => {
          if (error instanceof Error && error.message === 'memory_source_access_denied') return false;
          throw error;
        });
        if (!hasSource) return { skipped: 'owner_source_unavailable' };
        return evidenceRebuild.run(signal, memorySource.assertCurrent);
      },
      'threadIndex.refreshPending': async (_input: unknown, context?: Partial<PluginScheduledActionContext>) => {
        const signal = context?.signal;
        if (!threadIndexQueue || context?.schedule?.contributionId !== threadIndexSchedule || !signal) return;
        const hasSource = await memorySource.assertCurrent().then(() => true, (error: unknown) => {
          if (error instanceof Error && error.message === 'memory_source_access_denied') return false;
          throw error;
        });
        if (!hasSource) return { skipped: 'owner_source_unavailable' };
        return threadIndexQueue.flush(signal, memorySource.assertCurrent);
      },
      'library.encodePending': (input: unknown, context?: Partial<PluginScheduledActionContext>) =>
        libraryVectorBackfill
          ? libraryVectorBackfill(input, context?.schedule && context.signal ? { schedule: context.schedule, signal: context.signal } : undefined)
          : { completed: 0 },
      'deferredPeople.runDaily': (
        input: unknown,
        context?: Partial<PluginScheduledActionContext>,
      ) => peopleProposals && peopleOwnerId && deferredDelivery
        ? runPrivateDeferredPersonDaily(
            peopleProposals.deferredStore, peopleOwnerId, deferredDelivery, input,
            context?.schedule && context.signal ? { schedule: context.schedule, signal: context.signal } : undefined,
            undefined, undefined, peopleProposals.asrReentry,
          )
        : { processed: 0 },
      'curation.runScheduled': (input: unknown, context?: import('@clowder-ai/plugin-sdk').PluginActionContext & {
        schedule?: import('@clowder-ai/plugin-sdk').PluginScheduledActionContext['schedule']; signal?: AbortSignal;
      }) => curation
        ? curation.runScheduled(input, context?.schedule && context.signal ? { schedule: context.schedule, signal: context.signal } : undefined)
        : { processed: 0 },
      'memory.sessionOpening': async (input: unknown, caller?: import('@clowder-ai/plugin-sdk').PluginActionContext): Promise<SessionInitResult> => {
        const scope = input as SessionInitPayload | null;
        if (scope?.scope !== 'owner' || !caller || caller.userId !== scope.ownerUserId || caller.catId !== scope.catId ||
          caller.threadId !== scope.threadId) return { fragments: [] };
        return openingProfile.project(caller.userId, caller.catId, async () => caller.signal?.throwIfAborted());
      },
      // Admission probe. Business-parameter free: a Host must be able to ask
      // "what do you speak?" before it trusts any business call.
      [MEMORY_DESCRIBE_METHOD]: () => ({
        ...descriptor,
        operations: [
          ...descriptor.operations,
          ...(libraryWrite ? libraryWriteOperations : []),
          ...(expedition ? ['index.project.bootstrap', 'index.project.bootstrap.progress'] : []),
          ...(evidenceRebuild ? ['index.rebuild.start', 'index.rebuild.read'] : []),
          ...(threadIndexQueue ? [INDEX_THREADS_OBSERVE] : []),
          ...(tasteCueDisplay ? ['taste.cue_display'] : []),
          ...(cueSourceDisplay ? ['cue.source_display'] : []),
          ...(publishGovernance ? ['memory.publish_transition'] : []),
        ],
        matterDescriptionRoles: true,
        entitySeedSync: true,
      }),
      [MEMORY_DISPATCH_METHOD]: (
        input: unknown,
        caller?: import('@clowder-ai/plugin-sdk').PluginActionContext & { signal?: AbortSignal },
        ownerContext?: Parameters<PluginActionHandler>[2],
      ) => {
        const operation = (input as { operation?: unknown } | null)?.operation;
        if (typeof operation === 'string') {
          if (cueInvocation && cueInvocationOperations.some((candidate) => candidate === operation))
            return cueInvocation(input, caller?.signal);
          if (evidenceSearch && operation === 'search.evidence') {
            return evidenceSearch(input, caller).then((result) => {
              const sourceProjection = documents?.getPublishedStatus();
              return sourceProjection ? { ...result, sourceProjection } : result;
            });
          }
          if (evidenceSearch && operation === 'search.evidence_coverage') return evidenceSearch.coverage(input, caller);
          if (libraryRead && libraryReadOperations.some((candidate) => candidate === operation)) return libraryRead(input, caller);
          if (libraryWrite && libraryWriteOperations.some((candidate) => candidate === operation))
            return libraryWrite(input, caller);
          if (operation === 'library.search_document' && pageDocumentRead) return pageDocumentRead(input, caller);
          if (operation === 'library.page_search_documents' && pageDocuments)
            return pageDocuments(input, caller?.signal);
          if (privatePeopleBrowserOwnerAction && operation === 'people.owner.action') {
            if (caller?.browserAuthority !== 'confirmed') return { error: 'not_available' };
            return privatePeopleBrowserOwnerAction((input as { input?: unknown }).input, caller.browserActionBinding);
          }
          if (privatePeopleCallbackRedaction && operation === 'people.redact')
            return privatePeopleCallbackRedaction(input, caller);
          if (ports.memoryPeopleRedaction && (operation === 'people.redact' ||
            (operation === 'people.owner.action' && (input as { input?: { action?: unknown } }).input?.action === 'redact_item')))
            return dispatchPeopleRedaction(memorySource, ports.memoryPeopleRedaction, input);
          if (operation === 'people.claim.correct' || operation === 'people.claim.retire' || operation === 'people.event.amend') {
            if (privatePeopleCallbackMutations) return privatePeopleCallbackMutations(input, caller);
            if (ports.memoryPeopleOwnerMutations) return dispatchPeopleOwnerMutation(memorySource, ports.memoryPeopleOwnerMutations, input);
          }
          if (peopleBrowserOwnerAction && operation === 'people.owner.action') {
            const action = (input as { input?: { action?: unknown } }).input?.action;
            if (action === 'correct_claim' || action === 'retire_claim' || action === 'amend_event')
              return peopleBrowserOwnerAction(input);
          }
          if (operation.startsWith('event.view.')) return eventPage(input);
          if ((operation === 'event.owner_action' || operation === 'event.owner_action_recover') && eventOwnerAction) {
            return eventOwnerAction(input, caller);
          }
          if (operation === 'event.read_usage') return eventUsage(input);
          if (operation.startsWith('event.correction.') && eventCorrections)
            return eventCorrections.dispatch(input, caller, ownerContext);
          if (tasteProposals && (operation === 'taste.propose' || operation.startsWith('taste.proposal.')))
            return tasteProposals.dispatch(input, caller, ownerContext);
          if (operation === 'entity.propose' && entityProposals) return entityProposals.capture(input, caller);
          if (operation === 'entity.proposal.decide' && entityProposals) return entityProposals.decide(input, caller, ownerContext);
          if ((operation === 'entity.proposals.by_target' || operation === 'entity.proposals.match') && readEntityProposals)
            return readEntityProposals(input, caller, ownerContext);
          if (operation === 'profile.propose' && captureProfileProposal) return captureProfileProposal(input, caller);
          if ((operation === 'profile.proposal.get' || operation === 'profile.proposal.decide' ||
            operation === 'profile.proposals.by_target') && profileProposalDecisions)
            return profileProposalDecisions(input, caller, ownerContext);
          if (operation === 'approvals.read' && approvalRead) return approvalRead(input, caller, ownerContext);
          if (operation === 'cue.thread_overview.read' && overviewRead)
            return overviewRead(input, caller);
          if (operation === 'search.answer.publication' && searchAnswerPublication)
            return dispatchSearchAnswerPublication(storage, searchAnswerPublication, caller, input, memoryData.tasteProjectRoot);
          if (operation === 'search.answer.read' && searchAnswerRead)
            return dispatchSearchAnswerRead(storage.db, memorySource, searchAnswerRead, input, caller?.signal, memoryData.tasteProjectRoot);
          if (operation === 'search.navigation_source' && navigationSource)
            return dispatchMessageNavigationSource(storage.db, navigationSource, memorySource.assertCurrent, input, caller?.signal);
          if (operation === 'evidence.published_source' && memoryData.projectIndex)
            return dispatchPublishedEvidenceSource(documents, memorySource, memoryData.projectIndex.ownerUserId, input);
          if (operation === 'people.abstain') {
            const body = (input as { input?: unknown }).input;
            if (peopleProposals) return peopleProposals.abstain(body, caller);
            return dispatchPeopleAbstain(memorySource, body, ports.memoryPeopleOpportunity);
          }
          if (peopleProposals && (operation === 'people.defer' || operation === 'people.deferred.list' || operation === 'people.deferred.action'))
            return peopleProposals.deferred(operation, (input as { input?: unknown }).input, caller);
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
          if (operation === 'people.forget' && (input as { input?: { inspect?: unknown } }).input?.inspect === true) {
            if (privateProposalForget) return privateProposalForget.inspect(input, caller);
            if (ports.memoryPeopleProposalForgetRead)
              return dispatchPeopleProposalForgetInspect(memorySource, ports.memoryPeopleProposalForgetRead, input);
          }

          if (operation === 'people.forget') {
            const kind = (input as { input?: { kind?: unknown } }).input?.kind;
            if (kind === 'browser_proposal' || kind === 'callback_proposal') {
              if (privateProposalForget) return privateProposalForget.forget(input, caller);
              if (ports.memoryPeopleProposalForgetRead && ports.memoryPeopleProposalForgetWrite)
                return dispatchPeopleProposalForget(memorySource, ports.memoryPeopleProposalForgetRead, ports.memoryPeopleProposalForgetWrite, input);
            }
            if (kind === 'browser_person' || kind === 'callback_person') {
              if (privatePersonForget) return privatePersonForget(input, caller);
              if (ports.memoryPeoplePersonForget) return dispatchPeoplePersonForget(memorySource, ports.memoryPeoplePersonForget, input);
            }
          }
          if (operation === 'people.recall_display' && privatePeopleRecallDisplay) return privatePeopleRecallDisplay(input, caller);
          if (operation === 'people.disposition.episodes' && privatePeopleEpisodes)
            return privatePeopleEpisodes(input, caller);
          if (operation === 'people.subject_proof' && peopleSubject)
            return peopleSubject((input as { input?: unknown }).input);
          if (peopleProposals && operation === 'people.propose')
            return peopleProposals.capture((input as { input?: unknown }).input, caller);
          if (peopleProposals && operation === 'people.proposal.decide')
            return peopleProposals.decide((input as { input?: unknown }).input, caller, ownerContext);
          if (peopleProposals && operation === 'people.proposal.status')
            return peopleProposals.status((input as { input?: unknown }).input, caller, ownerContext);
          if (operation === 'people.propose' && ports.memoryPeopleRead && ports.memoryPeopleWrite?.changePublication && ports.memoryPeoplePublication) {
            return dispatchPeopleProposal({
              db: storage.db, source: memorySource, read: ports.memoryPeopleRead,
              changePublication: ports.memoryPeopleWrite.changePublication, ingress: ports.memoryPeoplePublication,
              opportunity: ports.memoryPeopleOpportunity,
            }, (input as { input?: unknown }).input);
          }
          if (operation === 'people.proposal.decide' && ports.memoryPeopleRead && ports.memoryPeopleWrite)
            return dispatchPeopleProposalTransition(memorySource, ports.memoryPeopleRead, ports.memoryPeopleWrite, (input as { input?: unknown }).input);
          if (peopleOwnerReads && (operation === 'people.owner.get' || operation === 'people.owner.usage' ||
            operation === 'people.owner.list' || operation === 'people.owner.source')) {
            return peopleOwnerReads(operation, (input as { input?: unknown }).input);
          }
          if (privatePeopleCallbackReads && (operation === 'people.recall' || operation === 'people.drill') &&
            (input as { acknowledgement?: unknown }).acknowledgement) {
            return privatePeopleCallbackReads(input, caller);
          }
          if (peopleReads && (operation === 'people.recall' || operation === 'people.drill' || operation === 'people.proposal.status' ||
            operation === 'people.owner.get' || operation === 'people.owner.usage' || operation === 'people.owner.list' || operation === 'people.owner.source')) {
            return peopleReads(operation, (input as { input?: unknown }).input);
          }
          if (curation && (operation === 'curation.config.get' || operation === 'curation.config.set' || operation === 'curation.status')) {
            return curation.dispatch(input);
          }
          if (reflectionLedger && Object.hasOwn(reflectionLedgerResults, operation)) return reflectionLedger(input, caller?.signal);
          if (operation === 'memory.reflect') {
            reflectDispatchSchema.parse(input);
            // This is the existing manual reflector, whose deployment has no model backend configured.
            return { reflection: '[reflect not configured — use search_evidence to find project knowledge]',
              degraded: false, dispositionMode: 'off' as const };
          }
          if (operation === 'taste.observatory' && observatory) return observatory.dispatch(input);
          if (operation === 'cue.source_display' && cueSourceDisplay) return cueSourceDisplay(input, caller);
          if (operation === 'taste.cue_display' && tasteCueDisplay) return tasteCueDisplay(input, caller);
          if (operation === 'memory.publish_transition' && publishGovernance) return publishGovernance(input, caller);
          if (tasteView && operation.startsWith('taste.view.')) return tasteView(input);
          if (operation === 'perspectives.run' && memoryData.projectIndex) {
            return dispatchPerspective(storage.db, memorySource, search, memoryData.projectIndex, input, perspectiveFederation);
          }
          if (operation.startsWith('knowledge.') && knowledge) return knowledge.dispatch(input, caller);
          if (operation === INDEX_GLOBAL_REBUILD && globalRebuild) return globalRebuild(input);
          if (operation.startsWith('distillation.') && distillation) return distillation.dispatch(input);
          if (operation === 'search.callback_evidence')
            return dispatchCallbackEvidence(storage.db, new EntityRegistryStore(storage.db), memorySource, input, recallShadow);
          if (operation === 'search.messages' && messageSearch) {
            return dispatchMessageSearch(storage.db, messageSearch(caller), queryEmbedding, input, caller?.signal, memoryData.tasteProjectRoot);
          }
          if (operation === 'library.diary.project' && diary) return diary.dispatch(input);
          if (operation === 'f163.query_replay')
            return queryReplay
              ? queryReplay(input, caller)
              : { status: 503, error: 'KnowledgeResolver not available' };
          if (operation.startsWith('f163.') && memoryData.projectIndex) {
            return dispatchGovernance(storage, memorySource, memoryData.projectIndex.ownerUserId, input, memoryData.projectIndex, search);
          }
          if (operation === INDEX_DOCUMENTS_COMMIT) return dispatchIndexDocuments(storage, memorySource, input);
          if (operation === INDEX_DOCUMENTS_MAINTAIN) return dispatchIndexMaintenance(storage, memorySource, input);
          if (operation === INDEX_THREADS_RECALL && memoryData.projectIndex) {
            return dispatchThreadRecall(storage, memorySource, memoryData.projectIndex.ownerUserId, input);
          }
          if (operation === INDEX_THREADS_OBSERVE && threadIndexQueue) {
            const { input: observation } = memoryThreadIndexObserve.parse(input);
            const { threadId, messageId, immediate } = observation;
            if (caller?.catId !== 'user' || caller.userId !== memoryData.projectIndex?.ownerUserId ||
              caller.threadId !== threadId || caller.ownerAuthProvenance !== 'strict')
              throw new Error('thread_index_observation_owner_required');
            const sourceMessage = messageId ? ports.messaging?.get(messageId) : undefined;
            return Promise.resolve(sourceMessage).then(async (message) => {
              await threadIndexQueue.mark(
                threadId,
                caller.assertCurrent,
                message?.threadId === threadId && message.userId === caller.userId ? message : undefined,
              );
              if (immediate && caller.signal) await threadIndexQueue.flush(caller.signal, caller.assertCurrent, threadId);
              return null;
            });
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
          if (operation === 'index.status')
            return dispatchIndexStatus(storage.db, input, libraryCatalog, caller).then((status) => ({
              ...status, passage_warmup_active: libraryVectorBackfill?.isProjectWarmupActive() ?? false,
            }));
          if (operation === 'recall.stats') return dispatchRecallStats(storage.db, input);
          if (operation === 'recall.tool_usage')
            return readRecallToolUsage(storage.db, memoryData.projectIndex?.ownerUserId, input, caller);
          if (operation === 'recall.metrics' || operation === 'recall.metrics.cross_cat')
            return recallMetrics.dispatch(input, assertCurrent, caller?.signal);
          if (lifecycleSource && (operation === 'recall.ledger' || operation.startsWith('recall.lifecycle.')))
            return dispatchRecallLifecycle(storage.db, lifecycleSource, input);
          if (trajectorySource && operation.startsWith('recall.trajectories.'))
            return dispatchRecallTrajectory(storage, trajectorySource, input);
          if (operation === 'cue.recall_page_stats' && memoryRecallPage && recallOwner)
            return dispatchCueRecallPageStats(storage.db, recallSource, recallOwner, memoryRecallPage, input);
          if (operation === 'cue.recall_page' && recallOwner && memoryRecallPage && recallOwnerView)
            return dispatchCueRecallPage(storage.db, recallSource, recallOwner,
              memoryRecallPage, recallPeople, input, recallOwnerView(recallOwner));
          if (operation === 'cue.recall_thread_events' && memoryRecallPage && recallOwnerView) {
            if (!caller || legacyRecallPage)
              return dispatchCueRecallThreadEvents(storage.db, recallSource, memoryRecallPage, recallPeople, input, recallOwnerView);
            if (caller.catId !== 'user' || (!caller.browserAuthority && caller.ownerAuthProvenance !== 'strict'))
              return { status: 403, error: 'Forbidden' };
            const people = caller.userId === recallOwner
              ? recallPeople
              : peopleProposals?.createRecallRead(caller.userId, memorySource);
            const scoped = createOwnedRecall(caller.userId, people, memorySource.readMessage, caller.signal);
            if (!scoped) return { status: 503, error: 'Recall reader unavailable' };
            return dispatchCueRecallThreadEvents(
              storage.db, { ...memorySource, admitCueInvocation: scoped.admitCueInvocation },
              scoped.port, people, input, scoped.createOwnerView,
              { threadId: caller.threadId, includeMatter: Boolean(caller.browserAuthority) },
            );
          }
          if (operation === 'recall.timeline') return dispatchRecallTimeline(storage.db, memorySource, input);
          if (operation === 'recall.event') return dispatchRecallEvent(storage.db, input);
          if (operation === 'recall.candidate') return dispatchRecallCandidate(storage.db, input);
          if (operation === 'recall.persist') return dispatchRecallPersist(storage, memorySource, input);
          if (operation === 'recall.anchors' || operation === 'recall.anchors.refresh') {
            return dispatchRecallAnchors(storage, memorySource, input);
          }
          if (operation === SEARCH_ANSWER_WRITE) return dispatchSearchAnswerWrite(storage, memorySource, input);
          if (cueTools && (operation === 'cue.prepare' || operation === 'cue.drill' || operation === 'cue.outcome')) return cueTools.dispatch(input, caller?.signal, caller);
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
                  if (libraryCatalog && libraryVectorBackfill) {
                    await storage.runWrite(async () => {
                      await memorySource.assertCurrent();
                      libraryCatalog.queueProjectVectorRebuild();
                    });
                  }
                  await threadIndexQueue?.requestCatchUp(() => memorySource.assertCurrent());
                  documents.start();
                  if (globalRebuild) await globalRebuild({ operation: INDEX_GLOBAL_REBUILD, input: {} });
                  return null;
                case 'rebuild':
                  return documents.rebuild(request.force, () => memorySource.assertCurrent());
                case 'update':
                  return documents.update(request.paths, () => memorySource.assertCurrent());
                case 'reindex':
                  return documents.reindex(request.paths, () => memorySource.assertCurrent());
                case 'warmup':
                  if (!libraryCatalog || !libraryVectorBackfill) throw new Error('project_vector_warmup_unavailable');
                  await storage.runWrite(async () => {
                    await memorySource.assertCurrent();
                    libraryCatalog.queueProjectVectorRebuild();
                  });
                  await ports.schedules?.triggerOwn({ contributionId: libraryVectorSchedule })
                    .catch(() => memorySource.assertCurrent());
                  return null;
                case 'exclude':
                  documents.addExcludes(request.paths);
                  return documents.rebuild(false, () => memorySource.assertCurrent());
              }
            });
          }
          if (operation === 'index.rebuild.start' || operation === 'index.rebuild.read') {
            if (!evidenceRebuild) throw new Error('evidence_rebuild_unavailable');
            return evidenceRebuild.dispatch(input, caller);
          }
          if (operation === 'index.project.bootstrap' || operation === 'index.project.bootstrap.progress') {
            return expedition?.(input, caller);
          }
          if (operation.startsWith('index.project.')) {
            return dispatchProjectIndex(storage, projectIndexClaims, () => memorySource.assertCurrent(), input);
          }
          if (operation.startsWith('matter.')) return dispatchMatter(matter, memorySource.caller, input);
          if (operation.startsWith('event.')) return dispatchEvent(storage.events, memorySource, input, ports.threads, ports.messaging);
          if (
            operation === CAPSULE_APPROVAL_OPERATION ||
            operation === CORPUS_APPROVAL_OPERATION ||
            operation === PRIMER_APPROVAL_OPERATION
          ) {
            return dispatchProfileApproval(profileRepository, storage, memorySource, input).then(async (result) => {
              if (result.outcome === 'written') openingProfile.refresh((await memorySource.caller()).userId);
              return result;
            });
          }
          if (operation === PROFILE_OWNER_ACTION_OPERATION && profileOwnerAction) return profileOwnerAction(input, caller);
          if (operation.startsWith('profile.')) {
            const result = dispatchProfile(profile, storage, memorySource, input);
            return operation === 'profile.mutate' || operation === 'profile.recover'
              ? result.then(async (outcome) => {
                  openingProfile.refresh((await memorySource.caller()).userId);
                  return outcome;
                })
              : result;
          }
          if (operation.startsWith('entity.')) return entity(input, caller?.browserAuthority === 'confirmed');
          if (tasteWriter && Object.hasOwn(tasteWriteOutputSchemas, operation)) {
            return tasteWriter.dispatch(input, caller?.browserAuthority === 'confirmed');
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
      let ports: ReturnType<typeof requireMemoryPorts> | undefined;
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

function requireBoundPorts(ports: ReturnType<typeof requireMemoryPorts> | undefined) {
  if (ports === undefined) {
    throw new TypeError('memory plugin requires Host-supplied authorized memory ports');
  }
  return ports;
}

export default createMemoryPluginModule();
