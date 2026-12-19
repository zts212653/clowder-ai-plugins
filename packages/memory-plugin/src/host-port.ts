import type { MemoryApprovalSourcePort, MemoryEntityProposalCapturePort, MemoryEntityProposalPort, MemoryEventPageSourcePort } from '@clowder-ai/plugin-memory-contract/proposals';
import type { MemoryPageDocumentSourcePort } from '@clowder-ai/plugin-memory-contract/library';
import type { MemoryAsrPersonMemoryPresentationPort, MemoryPeopleDeferredActionsPort, MemoryPeopleDeferredCapturePort, MemoryPeopleDeferredReadPort, MemoryPeopleLegacyReadPort, MemoryPeopleLegacyWritePort, MemoryPeoplePublicationPort, MemoryPeopleSubjectPort, MemoryPeopleOwnerMutationStore, MemoryPeopleBrowserOwnerActionStore, MemoryPeopleRedactionStore, MemoryPeopleProposalForgetReadStore, MemoryPeopleProposalForgetWriteStore, MemoryPeoplePersonForgetStore, MemoryDeferredPersonDailyPort, MemoryPeopleOpportunityPort } from '@clowder-ai/plugin-memory-contract/people';
import type { CueInvocationAdmission, MemoryCueInvocationPort, MemoryCueToolSourcePort, MemoryRecallPageSourcePort } from '@clowder-ai/plugin-memory-contract/cue';
import type { RecallInvocationOwner, ReflectionLedgerRequest } from '@clowder-ai/plugin-memory-contract/governance';
import type { CanonicalSearchCandidate, MessageNavigationAdmission, MessageNavigationRead, MessagePassageCandidate, MessageSearchAdmission } from '@clowder-ai/plugin-memory-contract/search';
import type { MemoryRecallLifecycleSourcePort, MemoryRecallTrajectorySourcePort } from '@clowder-ai/plugin-memory-contract/recall';
import type { MemoryThreadKvPort } from '@clowder-ai/plugin-memory-contract/thread-kv';
import type { EntityRecord } from './entity/registry-types.js';
import type { MatterSourceReaders } from './matters/matter-source.js';
import type { MatterCallAuthority } from './operations/matter.js';

export type { MemoryThreadKvPort };

/** Existing data coordinates and invocation-bound grants supplied to the official worker. */
export interface MemoryHostPorts {
  readonly memoryPeopleRead?: MemoryPeopleLegacyReadPort;
  readonly memoryPeopleWrite?: MemoryPeopleLegacyWritePort;
  readonly memoryPeoplePublication?: MemoryPeoplePublicationPort;
  readonly memoryPeopleSubject?: MemoryPeopleSubjectPort;
  readonly memoryPeopleOwnerMutations?: MemoryPeopleOwnerMutationStore;
  readonly memoryPeopleBrowserOwnerActions?: MemoryPeopleBrowserOwnerActionStore;
  readonly memoryPeopleRedaction?: MemoryPeopleRedactionStore;
  readonly memoryPeopleDeferredRead?: MemoryPeopleDeferredReadPort;
  readonly memoryPeopleDeferredCapture?: MemoryPeopleDeferredCapturePort;
  readonly memoryPeopleDeferredActions?: MemoryPeopleDeferredActionsPort;
  readonly memoryPeopleProposalForgetRead?: MemoryPeopleProposalForgetReadStore;
  readonly memoryPeopleProposalForgetWrite?: MemoryPeopleProposalForgetWriteStore;
  readonly memoryPeoplePersonForget?: MemoryPeoplePersonForgetStore;
  readonly memoryDeferredPersonDaily?: MemoryDeferredPersonDailyPort;
  readonly memoryPeopleOpportunity?: MemoryPeopleOpportunityPort;
  readonly memoryAsrPersonMemoryPresentation?: MemoryAsrPersonMemoryPresentationPort;
  readonly memoryPageDocuments?: MemoryPageDocumentSourcePort;
  readonly memoryRecallPage?: MemoryRecallPageSourcePort;
  readonly memoryCueInvocation?: MemoryCueInvocationPort;
  readonly memoryCueTools?: MemoryCueToolSourcePort;
  readonly memoryEventPage?: MemoryEventPageSourcePort;
  readonly memoryApprovalSource?: MemoryApprovalSourcePort;
  readonly memoryEntityProposals?: MemoryEntityProposalPort;
  readonly memoryEntityProposalCapture?: MemoryEntityProposalCapturePort;
  readonly memoryDatabase: MemoryDatabasePort;
  readonly memoryEmbedding?: MemoryEmbeddingPort;
  readonly memoryData: {
    readonly dataDir: string;
    readonly entitySeeds?: readonly EntityRecord[];
    readonly diaryOwnerUserId?: string;
    readonly eventDbPath: string;
    readonly globalDbPath?: string;
    readonly globalKnowledge?: {
      readonly ownerUserId: string;
      readonly skillsRoot: string;
      readonly memoryRoot: string;
      readonly personalDbPath?: string;
    };
    readonly tasteProjectRoot?: string;
    /** Worker-derived installation directory for private vignettes. */
    readonly tastePrivateRoot?: string;
    /** Worker-derived installation directory for locally persisted regular preferences. */
    readonly tasteLocalRoot?: string;
    readonly tasteOwnerUserId?: string;
    readonly tastePublisherName?: string;
    readonly projectIndex?: {
      readonly homeProjectPath?: string;
      readonly docsRoot: string;
      readonly displayName?: string;
      readonly roadmapPath?: string;
      readonly ownerUserId: string;
      readonly publishedRoot?: string;
      readonly excludes?: string[];
      readonly transcriptDataDir?: string;
      readonly listExcludedThreadIds?: () => Promise<string[]>;
    };
  };
  readonly memorySource: MatterSourceReaders & {
    caller(): Promise<MatterCallAuthority>;
    assertCurrent(): Promise<void>;
    messageAvailability?(
      threadId: string, messageId: string, mode?: { directUser?: true },
    ): Promise<'available' | 'missing' | 'forbidden'>;
    admitReflectionLedger?(request: ReflectionLedgerRequest): Promise<{ ownerUserId: string }>;
    hasAuthoredHtmlWidget?(): Promise<boolean>;
    currentWorkPreparationScope?(): Promise<{ sourceMessageId: string; contextEpoch: number; projectPath?: string } | null>;
    readMessageNavigationSource?(input: MessageNavigationRead): Promise<MessageNavigationAdmission | null>;
    admitCueInvocation?(input: { threadId: string; invocationId: string }): Promise<CueInvocationAdmission>;
    resolveRecallInvocation?(input: { invocationId: string }): Promise<RecallInvocationOwner>;
    isRecallThreadOwned?(input: { threadId: string }): Promise<boolean>;
    admitRecallLifecycle?: MemoryRecallLifecycleSourcePort['admitRecallLifecycle'];
    admitRecallTrajectory?: MemoryRecallTrajectorySourcePort['admitRecallTrajectory'];
    isOwnedRecallTrajectoryInvocation?: MemoryRecallTrajectorySourcePort['isOwnedRecallTrajectoryInvocation'];
    readRecallTrajectoryDecisionFacts?: MemoryRecallTrajectorySourcePort['readRecallTrajectoryDecisionFacts'];
    admitMessageSearch?(input: { threadId?: string }): Promise<MessageSearchAdmission>;
    projectMessageSearchCandidates?(input: { query: string; candidates: MessagePassageCandidate[] }): Promise<Array<CanonicalSearchCandidate | null>>;
  };
}

/** Query vector and index identity supplied by the Host's authorized embedding port. */
export interface MemoryQueryVector {
  readonly model: {
    readonly modelId: string;
    readonly modelRev: string;
    readonly dim: number;
    readonly generationId?: string;
    readonly representationFingerprint?: string;
  };
  readonly vector: readonly number[];
}

export interface MemoryEmbeddingPort {
  embedQuery(query: string, retained?: { modelId: string; dim: number }): Promise<MemoryQueryVector | null>;
}

/**
 * The evidence database the Host resolved for this deployment.
 *
 * Only the coordinate travels: the plugin runs in a worker thread and cannot be
 * handed a connection. The activation opens exactly one handle on this path
 * (`openMemoryStorage`) and every evidence consumer shares it; the plugin never
 * derives a path of its own — `dataPath`, the deployment default, or any other
 * root is not a substitute, because that path may name a different file entirely.
 *
 * `storageFormat` stays the literal `1` so a Host that resolves a different
 * format cannot be admitted by widening the type here.
 */
export interface MemoryDatabasePort {
  /** Absolute path the Host resolved for evidence storage. Diagnostic and open target only. */
  readonly canonicalPath: string;
  /** Storage format the Host can still read and roll back to. */
  readonly storageFormat: 1;
  /** Host assigns the Worker canonical evidence schema ownership, including provisioning and compatible legacy upgrades. */
  readonly allowProvision?: boolean;
  /** Adopt these legacy inputs into the installation's stable private directory. */
  readonly installPrivateSqlite?: true;
  readonly legacyPendingActionsPath?: string;
  /** Legacy Library registry and external SQLite sources have no active Host writers. */
  readonly legacyLibraryWritersRetired?: true;
}
