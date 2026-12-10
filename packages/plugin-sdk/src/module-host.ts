import type {
  MessageDraft,
} from '@clowder-ai/plugin-contract';
import type {
  PluginTaskDataControllerBindInput,
  PluginTaskDataControllerMutationResult,
  PluginTaskDataControllerRevokeInput,
  PluginTaskDataControllerSummary,
} from './task-data-controller.js';
export type {
  PluginTaskDataControllerBinding,
  PluginTaskDataControllerBindInput,
  PluginTaskDataControllerMutationResult,
  PluginTaskDataControllerRevokeInput,
  PluginTaskDataControllerSummary,
} from './task-data-controller.js';

export type ModulePluginLogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface PluginStorageEntry {
  /** Opaque monotonic fence. Later writes to the same key are greater. */
  readonly revision: number;
  readonly value: unknown;
}

export interface PluginStorageCompareAndSetResult {
  readonly applied: boolean;
  readonly revision?: number;
}

export interface PluginStorageDeleteResult {
  readonly deleted: boolean;
  readonly revision?: number;
}

export interface PluginStorageScanInput {
  readonly prefix: string;
  readonly suffix?: string;
  readonly cursor?: string;
  /** Redis COUNT is a work hint, not a hard response limit. */
  readonly count?: number;
}

export interface PluginStoragePage {
  /** An empty page may be nonterminal. "0" completes an iteration. No snapshot guarantee. */
  readonly cursor: string;
  readonly entries: Readonly<Record<string, PluginStorageEntry>>;
}

/** One projection per original record; the Host binds the plugin namespace. No lifecycle or multi-record transaction policy. */
export interface PluginStorageLexProjection { readonly schema: string; readonly keys: readonly string[] }
export interface PluginStorageProjection { readonly index: string; readonly score: number | null; readonly lex?: PluginStorageLexProjection }
export interface PluginStorageLexBuildInput { readonly schema: string; readonly prefixes: readonly string[] }
export type PluginStorageLexBuildResult = { readonly status: 'building' | 'ready'; readonly version: string }
  | { readonly status: 'not_ready'; readonly reason: string };
export interface PluginStorageLexInput { readonly schema: string; readonly prefix: string; readonly limit: number; readonly cursor?: string }
export type PluginStorageLexPage = { readonly status: 'not_ready'; readonly reason: string } | { readonly status: 'changed' } | {
  readonly status: 'ready'; readonly version: string; readonly total: number; readonly nextCursor: string | null;
  readonly entries: Readonly<Record<string, PluginStorageEntry>>;
};
export interface PluginStorageDueInput { readonly index: string; readonly before: number; readonly limit: number }
export type PluginStorageDuePage = { readonly status: 'not_ready' } | {
  readonly status: 'ready'; readonly version: string; readonly entries: Readonly<Record<string, PluginStorageEntry>>;
};

export interface PluginStorageHost {
  /** Optional source-owned routes. Pages fence generation and membership; row values are current per page. */
  queryByLexPrefix?(input: PluginStorageLexInput): Promise<PluginStorageLexPage>;
  /** One resumable census page per call. Reads never build or repair this projection. */
  rebuildLexIndex?(input: PluginStorageLexBuildInput): Promise<PluginStorageLexBuildResult>;
  /** Optional on older Hosts. Indexed rows reject ordinary writes that omit the projection. */
  compareAndSetIndexed?(key: string, expectedRevision: number | null, value: unknown, projection: PluginStorageProjection): Promise<PluginStorageCompareAndSetResult>;
  /** No scan/list fallback. not_ready is distinct from a ready empty result. */
  readDue?(input: PluginStorageDueInput): Promise<PluginStorageDuePage>;
  /** Explicit resumable census only, never an implicit part of a due read. */
  rebuildIndex?(index: string): Promise<{ readonly status: 'ready'; readonly version: string }>;
  get(key: string): Promise<PluginStorageEntry | undefined>;
  list(): Promise<Readonly<Record<string, PluginStorageEntry>>>;
  /** Optional on older Hosts. New callers must not replace a missing scan with a full list. */
  scan?(input: PluginStorageScanInput): Promise<PluginStoragePage>;
  set(key: string, value: unknown): Promise<{ readonly revision: number }>;
  compareAndSet(
    key: string,
    expectedRevision: number | null,
    value: unknown,
  ): Promise<PluginStorageCompareAndSetResult>;
  delete(key: string, expectedRevision?: number): Promise<PluginStorageDeleteResult>;
}

export interface PluginThreadSummary {
  readonly id: string;
  /** Canonical creator when supplied by the Host; readability alone proves no ownership. */
  readonly createdBy?: string;
  /** True for a Host-managed system conversation. Optional on older Hosts. */
  readonly systemManaged?: boolean;
  /** Canonical project selected by the Host; never a caller-provided cwd. */
  readonly projectRef?: string;
  /** Host-authored navigation after owner/visibility/deleted filtering. Never
   * reconstruct this URL from plugin configuration, payloads or thread IDs. */
  readonly deepLinkUrl: string;
  readonly title: string | null;
  readonly createdAt: number;
  readonly lastActiveAt: number;
  readonly preferredCats: readonly string[];
  readonly featureRefs: readonly string[];
  /** Persisted facts available only on an explicitly requested current owner list row. */
  readonly storedContext?: {
    readonly participants: readonly string[];
    readonly backlogItemId?: string;
    readonly summary?: string;
  };
}

export interface PluginThreadMessage {
  readonly id: string;
  readonly timestamp: number;
  readonly content: string;
  /** Canonical message facts returned only for an explicit current owner read. */
  readonly storedContent?: {
    readonly timestamp: number;
    readonly catId?: string;
    readonly origin?: 'stream' | 'callback' | 'briefing';
    readonly contentBlocks?: readonly unknown[];
    readonly richBlocks?: readonly unknown[];
  };
  readonly sender: { readonly kind: 'owner' | 'cat' | 'system'; readonly catId?: string };
  /** Persisted ordinary response status, correlated to its exact input messages. */
  readonly response?: {
    readonly executionId: string;
    readonly inputMessageIds: readonly string[];
    readonly status: 'processing' | 'completed' | 'failed' | 'canceled' | 'interrupted';
    readonly startedAt: number;
    readonly completedAt?: number;
  };
}

export interface PluginThreadCat {
  readonly catId: string;
  readonly displayName: string;
  readonly aliases: readonly string[];
}

export interface PluginThreadCats {
  readonly participants: readonly (PluginThreadCat & {
    readonly lastMessageAt: number;
    readonly messageCount: number;
    readonly lastResponseHealthy?: boolean;
  })[];
  readonly routableNow: readonly PluginThreadCat[];
  readonly routableNotJoined: readonly PluginThreadCat[];
  readonly notRoutable: readonly PluginThreadCat[];
}

export interface PluginThreadCreateInput {
  readonly title: string;
  readonly parentThreadId?: string;
  /** Host validates this directory using the ordinary project-path policy.
   * Mutually exclusive with parentThreadId. Omit to use the Host project. */
  readonly projectRef?: string;
  readonly participants?: readonly string[];
}

export type PluginThreadTimelineRequest = {
  readonly kind: 'timeline';
  readonly selection?:
    | { readonly kind: 'exact'; readonly messageIds: readonly string[] }
    | { readonly kind: 'following'; readonly afterMessageId: string; readonly limit: number };
};

export interface PluginTimelineMessage {
  readonly threadId: string;
  readonly messageId: string;
  readonly content: string;
  readonly contentBlocks?: import('./message-read.js').PluginMessage['contentBlocks'];
  readonly richBlocks?: readonly unknown[];
  readonly timestamp: number;
  readonly timelineOrderAt: number;
  readonly publiclyQuotable: boolean;
  readonly attribution: { readonly speaker: string; readonly speakerLabel?: string };
}

export type PluginThreadTimelineResult =
  | { readonly kind: 'timeline'; readonly access: 'forbidden' }
  | {
      readonly kind: 'timeline';
      readonly access: 'allowed';
      readonly threadTitle: string | null;
      readonly messages: readonly (PluginTimelineMessage | null)[];
    };

export type PluginThreadHistoryRequest =
  | PluginThreadTimelineRequest
  | { readonly kind: 'head' }
  | { readonly kind: 'navigation'; readonly messageId: string }
  | { readonly kind: 'resolve'; readonly cursor: string }
  | { readonly kind: 'inspect'; readonly messageId: string; readonly visibilityOnly?: true }
  | {
      readonly kind: 'forward';
      readonly after?: string | null;
      readonly until?: string | null;
      readonly startedAt?: number;
      readonly limit: number;
      /** Include queued owner positions. Unpublished message bodies stay omitted. */
      readonly includeQueuedUserMessages?: true;
    };

/** A traversed timeline position; body content is supplied only for readable rows. */
export interface PluginScannedMessage {
  readonly id: string;
  readonly cursor: string;
  readonly timestamp: number;
  readonly textLength: number;
  /** An owned user-authored position, without exposing a queued body. */
  readonly ownerAuthored?: true;
  readonly message: import('./message-read.js').PluginMessage | null;
}

export type PluginThreadHistoryResult =
  | PluginThreadTimelineResult
  | { readonly kind: 'navigation'; readonly target: { readonly threadId: string; readonly messageId: string; readonly title: string | null } | null }
  | { readonly kind: 'head'; readonly cursor: string | null; readonly lastActivityAt: number | null }
  | { readonly kind: 'resolve'; readonly cursor: string | null }
  | {
      readonly kind: 'inspect';
      /** Whether a live row is published, independently of whether its body is available. */
      readonly published: boolean;
      /** Exact owned lifecycle metadata, present only for a body-free inspect. */
      readonly visibility?: 'published' | 'queued' | 'recalled';
      /** Canonical author identity when the live row belongs to the configured owner. */
      readonly authorCatId?: string | null;
      readonly message: import('./message-read.js').PluginMessage | null;
    }
  | {
      readonly kind: 'forward';
      readonly scanned: readonly PluginScannedMessage[];
      readonly scanIncomplete: boolean;
    };

export interface PluginThreadHost {
  get(threadId: string): Promise<PluginThreadSummary | null>;
  /** Current member's live context generation and own pending rich block kinds. */
  activeInvocation?(): Promise<{ readonly contextEpoch: number; readonly richBlockKinds: readonly string[] } | null>;
  /** Resolves a retained invocation's canonical thread for the authenticated owner. */
  invocationBinding?(invocationId: string): Promise<
    { readonly kind: 'owned'; readonly threadId: string } | { readonly kind: 'foreign' | 'unverified' }
  >;
  /** Live owner-visible keyset; use the previous page's last position. A short
   * or empty page ends this traversal, not an immutable cross-page snapshot.
   * `threadIds` selects an exact owner-visible candidate set and is mutually
   * exclusive with directory pagination. */
  list(options?: {
    readonly limit?: number;
    readonly before?: { readonly lastActiveAt: number; readonly id: string };
    readonly threadIds?: readonly string[];
    readonly includeStoredContext?: true;
  }): Promise<readonly PluginThreadSummary[]>;
  /** Exclusive timeline cursor: timestamp and id must come from the same returned row. */
  readMessages(threadId: string, options: {
    readonly before?: { readonly timestamp: number; readonly id: string };
    readonly limit: number;
    readonly includeStoredContent?: true;
  }): Promise<readonly PluginThreadMessage[]>;
  /** Read-only session archives, available to packages with an admitted archive declaration. */
  listSessionArchives?(options: import('./session-archive.js').PluginSessionArchiveList): Promise<readonly import('./session-archive.js').PluginSessionArchive[]>;
  readSessionArchive?(options: import('./session-archive.js').PluginSessionArchiveRead): Promise<import('./session-archive.js').PluginSessionArchivePage>;
  /** Supports the explicitly scoped live timeline arm of history. */
  readonly scopedTimeline?: true;
  /** Owner-scoped positions use the Host's canonical visibility order. In forward mode after
   * is exclusive, until is inclusive, and limit is 1–200. A missing body still occupies a position. */
  /** This Host accepts the body-free inspect request. */
  readonly historyVisibility?: true;
  history?(threadId: string, request: PluginThreadHistoryRequest): Promise<PluginThreadHistoryResult>;
  getCats(threadId: string): Promise<PluginThreadCats>;
  addParticipants(input: { readonly threadId: string; readonly catIds: readonly string[] }): Promise<PluginThreadSummary>;
  create(input: PluginThreadCreateInput): Promise<PluginThreadSummary>;
  update(threadId: string, patch: { readonly title?: string; readonly preferredCats?: readonly string[] }): Promise<PluginThreadSummary>;

}

export type PluginTaskKind = 'work' | 'pr_tracking' | 'issue_tracking';
export type PluginTaskStatus = 'todo' | 'doing' | 'blocked' | 'done';

/** Complete neutral wait snapshot; Host supplies instance and invocation identity. */
export interface PluginWaitUpdate {
  readonly expectedGeneration: number | null;
  readonly generation: number;
  readonly active: { readonly expiresAt?: number } | null;
  readonly outcome?: {
    readonly outcomeId: string;
    readonly generation: number;
    readonly ownerFence: { readonly kind: 'containing_task'; readonly generation: number };
    readonly reason: 'matched' | 'subject_terminal' | 'expired' | 'owner_changed' | 'superseded' | 'user_cancel';
    readonly delivery: 'pending' | 'delivered' | 'not_applicable' | 'legacy_unfenced';
  };
}

export interface PluginTaskWait {
  readonly pluginInstanceId: string;
  readonly generation: number;
  readonly await?: { readonly generation: number; readonly expiresAt?: number };
  readonly waitOutcome?: PluginWaitUpdate['outcome'];
}

/** Minimal stable projection of the Host-owned TaskItem. */
export interface PluginTaskItem {
  readonly pluginWait?: PluginTaskWait;
  readonly id: string;
  readonly kind: PluginTaskKind;
  readonly threadId: string;
  readonly subjectKey: string | null;
  readonly title: string;
  readonly ownerCatId: string | null;
  readonly status: PluginTaskStatus;
  readonly why: string;
  readonly createdBy: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** Read-only owner/source summary. It is never a Task admission or execution grant. */
export interface PluginTaskEntrustedWorkSummary {
  readonly revision: number;
  readonly time?: PluginTaskWorkTime;
  readonly artifactRefs?: readonly string[];
  readonly closure: { readonly state: string };
  readonly admission: {
    readonly sourceRefs: readonly string[];
    readonly authorityRef?: string;
    /** Host-verified historical receipt coordinate; read-only and never an execution grant. */
    readonly hostReceipt?: {readonly receiptRef: string; readonly sourceRef: string; readonly catId: string};
  };
  readonly dataController?: PluginTaskDataControllerSummary;
}

/** All Task reads explicitly distinguish an unowned legacy Task from an absent projection. */
export interface PluginTaskReadItem extends PluginTaskItem {
  readonly userId: string | null;
  readonly entrustedWork?: PluginTaskEntrustedWorkSummary;
}

export interface PluginTaskCreateInput {
  /** Original Task/Schedule data; does not prepare or dispatch an execution. */
  readonly entrustedWork?: PluginTaskWorkData;
  readonly threadId: string;
  readonly title: string;
  readonly why?: string;
  readonly kind?: PluginTaskKind;
  readonly subjectKey?: string | null;
  readonly ownerCatId?: string | null;
}

interface PluginTaskFieldsPatch {
  readonly entrustedWork?: PluginTaskWorkMutation;
  readonly title?: string;
  readonly status?: PluginTaskStatus;
  readonly why?: string;
  readonly ownerCatId?: string | null;
  readonly threadId?: string;
}

/** Existing canonical Work time representation, projected by the Task owner. */
export type PluginTaskWorkTime = {
  readonly businessDeadline?: {readonly value: number; readonly sourceRef: string};
  readonly reviewBy?: {readonly value: number; readonly sourceRef: string};
  readonly plannedStart?: {readonly value: number; readonly sourceRef: string};
  readonly actualStart?: {readonly value: number; readonly sourceRef: string};
  readonly estimatedCompletion?: {readonly value: number; readonly sourceRef: string};
};
export interface PluginTaskWorkData {
  readonly sourceMessageId: string;
  readonly intendedOutcome: string;
  readonly closure: {readonly condition: string; readonly expectedSignal: string};
  readonly time?: PluginTaskWorkTime;
}
export type PluginTaskWorkMutation = {
  readonly expectedRevision: number;
  readonly artifactRefs?: readonly string[];
  readonly time?: {readonly [K in keyof PluginTaskWorkTime]?: PluginTaskWorkTime[K] | null};
  readonly progress?: {readonly summary: string; readonly nextStep?: string; readonly blockerReason?: string; readonly sourceRef: string} | null;
} | {
  readonly expectedRevision: number;
  readonly closure: {readonly state: 'satisfied'; readonly condition: string; readonly expectedSignal: string; readonly evidenceRefs: readonly string[]}
    | {readonly state: 'cancelled' | 'abandoned'; readonly condition: string; readonly expectedSignal: string; readonly evidenceRefs: readonly string[];
      readonly disposition: {readonly kind: 'cancelled' | 'abandoned'; readonly actorKind: 'human' | 'owner'; readonly actorRef: string;
        readonly authorityRef: string; readonly dispositionRef: string; readonly disposedAt: number}};
};

/** Exactly one ordinary Task selector. */
export type PluginTaskSelector = {readonly id: string; readonly subjectKey?: never}
  | {readonly subjectKey: string; readonly id?: never};
export interface PluginTaskFilter {
  readonly threadId?: string;
  readonly kind?: PluginTaskKind;
}
export interface PluginTaskCreateOptions {
  /** Defaults to error. Update requires a non-empty subjectKey and preserves Host atomic ensure semantics. */
  readonly onConflict?: 'error' | 'update';
}
export interface PluginTaskUpdateConditions {
  readonly expectedThreadId?: string;
}
/** A wait patch is one atomic update and cannot mix ordinary fields or Work mutations. */
export type PluginTaskUpdateInput = (PluginTaskFieldsPatch & {readonly wait?: never})
  | ({readonly wait: PluginWaitUpdate} & {readonly [K in keyof PluginTaskFieldsPatch]?: never});

export interface PluginTaskHost {
  /** Ordinary data only; Work writes keep their admission grant and do not dispatch execution. */
  get(selector: PluginTaskSelector): Promise<PluginTaskReadItem | null>;
  list(filter: PluginTaskFilter): Promise<readonly PluginTaskReadItem[]>;
  create(input: PluginTaskCreateInput, options?: PluginTaskCreateOptions): Promise<PluginTaskItem>;
  update(taskId: string, patch: PluginTaskUpdateInput, conditions?: PluginTaskUpdateConditions): Promise<PluginTaskItem | null>;
  bindDataController(input: PluginTaskDataControllerBindInput): Promise<PluginTaskDataControllerMutationResult>;
  revokeDataController(input: PluginTaskDataControllerRevokeInput): Promise<PluginTaskDataControllerMutationResult>;
}

/** Raw Host adapter shape. Controller ports are optional only so a new SDK can
 * fail closed with an older Host instead of pretending a fallback exists. */
export type PluginTaskHostAdapter = Omit<PluginTaskHost, 'bindDataController' | 'revokeDataController'> &
  Partial<Pick<PluginTaskHost, 'bindDataController' | 'revokeDataController'>>;

export type PluginMessageContent =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly url: string; readonly alt?: string }
  | {
      readonly type: 'file';
      readonly url: string;
      readonly fileName: string;
      readonly mimeType: string;
      readonly fileSize: number;
    }
  | { readonly type: 'code'; readonly code: string; readonly language?: string; readonly filename?: string }
  | { readonly type: 'tool_call'; readonly toolName: string; readonly toolId: string; readonly input: Record<string, unknown> }
  | { readonly type: 'tool_result'; readonly toolId: string; readonly result: unknown; readonly isError?: boolean }
  | { readonly type: 'context_attachment'; readonly attachment: unknown };

export type PluginMessagingDraft = Omit<MessageDraft, 'address'> & {
  readonly wake?: 'auto' | { readonly catId: string; readonly exact?: true };
  readonly sender?: { readonly id: string; readonly name?: string };
  readonly contentBlocks?: readonly PluginMessageContent[];
  readonly identity?: string;
  readonly url?: string;
  readonly meta?: Readonly<Record<string, unknown>>;
  /** Explicit response progress for one Host-issued addressed delivery. Content alone is not completion. */
  readonly response?: { readonly deliveryId: string; readonly status: 'processing' | 'completed' | 'failed' | 'canceled' | 'interrupted' };
};

export interface PluginMessagingSubscribeOptions {
  readonly contributionId?: string;
  readonly includeOwnMessages?: boolean;
}

/** Current delivery message arm; execution status uses the same declared handler. */
export type PluginMessagingDelivery = import('@clowder-ai/plugin-contract').PluginMessageDelivery;

export type PluginPublishedMessageRef = { readonly threadId: string } & (
  { readonly messageId: string } | { readonly invocationId: string }
);
export type PluginRichAttachment = {
  readonly pluginId: string;
  readonly blockId: string;
  readonly reference: string;
  readonly sourceMessageId?: string;
  readonly referenceRevision?: string;
};
export type PluginRichAttachmentInput = Omit<PluginRichAttachment, 'pluginId' | 'blockId'> & {
  readonly threadId: string;
  readonly messageId: string;
  readonly block: Readonly<Record<string, unknown>>;
};

export type PluginPublishedMessage = import('./message-read.js').PluginMessage & {
  readonly publication: {
    readonly explicitPost: boolean;
    readonly responseInvocationId?: string;
    readonly timelineOrderAt: number;
    readonly threadTitle: string | null;
    readonly sourceDigest: string;
    readonly annotations?: readonly unknown[];
    readonly richAttachments?: readonly PluginRichAttachment[];
    readonly attribution: { readonly speaker: string; readonly speakerLabel?: string };
  };
};

export interface PluginMessagingHost {
  /** Current public source with exact thread visibility, optionally by committed member response. */
  readPublished?(reference: PluginPublishedMessageRef): Promise<PluginPublishedMessage | null>;
  /** Complete bounded public workspace window for the authenticated owner and causal source. */
  readOwnerMessageWindow?(input: { readonly endMessageId: string; readonly windowMs: number }): Promise<
    | { readonly kind: 'complete'; readonly untilInclusive: number; readonly rows: readonly {
        readonly id: string; readonly threadId: string; readonly text: string; readonly occurredAt: number;
      }[] }
    | { readonly kind: 'not_available' }
  >;
  /** Bound exact published coordinates for one current action. Finish before using the result. */
  beginPublishedSnapshot?(references: readonly { readonly threadId: string; readonly messageId: string }[]): Promise<{ snapshotId: string } | null>;
  finishPublishedSnapshot?(snapshotId: string): Promise<boolean>;
  /** Append a card to an admitted, completed member output without changing its body. */
  appendRichAttachment?(input: PluginRichAttachmentInput): Promise<{ messageId: string; blockId: string } | null>;
  /** Persistent message facts, subject to ordinary content-read authority. */
  get(messageId: string, options?: import('./message-read.js').PluginMessageReadOptions): Promise<import('./message-read.js').PluginMessage | null>;
  /** Durable own-send lookup, independent of the transport ledger's retention.
   * Absent on older Hosts. Recipients are admitted Queue targets, not execution or read receipts. */
  findSent?(input: { readonly threadId: string; readonly idempotencyKey: string }): Promise<{
    readonly messageId: string;
    readonly threadId: string;
    readonly content: string;
    readonly routedCatIds: readonly string[];
    readonly deliveryStatus?: 'queued' | 'delivered' | 'canceled';
  } | null>;
  send(input: PluginMessagingDraft & { readonly threadId: string }): Promise<{
    readonly messageId: string;
    readonly threadId: string;
  }>;
  subscribe(input: {
    readonly threadId: string;
    /** Omit to route through this instance's fixed delivery surface. */
    readonly method?: string;
    readonly includeOwnMessages?: boolean;
  }): Promise<void>;
  unsubscribe(input: { readonly threadId: string }): Promise<void>;
}

export interface PluginCapabilityHost {
  issueExternal(input: { readonly capabilityId: string; readonly ttlSeconds: number }): Promise<{
    readonly token: string;
    readonly tokenId: string;
    readonly issuedAt: number;
    readonly expiresAt: number;
    readonly refreshRecommendedAt: number;
    readonly forwarding: {
      readonly upstreamLoopbackOrigin: string;
      readonly relativePath: string;
      readonly method: 'POST';
    };
  }>;
  inspectExternal(input: { readonly token: string; readonly capabilityId: string }): Promise<{
    readonly usable: boolean;
    readonly reason: string;
    readonly expiresAt?: number;
    readonly remainingSeconds?: number;
    readonly refreshRecommended: boolean;
  }>;
}

/** Available while installed, including disabled setup and uninstall. No runtime effects. */
export type ModulePluginSettingsHost = Pick<ModulePluginHostShape, 'pluginInstanceId' | 'capability' | 'external' | 'dataPath' | 'config' | 'secrets' | 'storage' | 'log'>;

/** Structural mirror of the Host-owned in-process module surface. */
export interface ModulePluginHostShape {
  readonly runtimeInfo?: import('./runtime-info.js').PluginRuntimeInfoHost;
  /** Optional Host-owned seam, supplied only to its verified installed Collective instance. */
  readonly collectiveArtifactOwner?: import('./collective-artifact-owner.js').CollectiveArtifactOwnerPort;
  /** Installation attribution supplied by the Host, never the manifest's package id. */
  readonly pluginInstanceId: string;
  /** Host-authenticated capability operations; caller identity is never accepted as input. */
  readonly capability?: PluginCapabilityHost;
  readonly members?: import('./members.js').PluginMemberHost;
  /** Available only on Hosts with persistent, controlled member execution. */
  readonly memberSessions?: import('./member-sessions.js').PluginMemberSessionsHost;
  readonly memberRuns?: import('./member-runs.js').PluginMemberRunsHost;
  readonly managedThreads?: import('./managed-threads.js').PluginManagedThreadsHost;
  readonly documentEncoder?: import('./document-encoder.js').PluginDocumentEncoderHost;
  /** Submits one of this installation's active declared schedules from a current owner action. */
  readonly schedules?: { triggerOwn(input: { readonly contributionId: string }): Promise<void> };
  /** Current native owner Chat source and call-lifetime fences; absent on older Hosts. */
  readonly ownerChat?: import('./owner-chat.js').PluginOwnerChatHost;
  /** Runtime-only owner-scoped usage facts, supplied to Usage Lens when supported. */
  readonly usage?: import('./usage.js').PluginUsageHost;
  readonly config: { get(key: string): Promise<unknown> };
  readonly secrets: { get(key: string): Promise<string | undefined> };
  readonly storage: PluginStorageHost;
  readonly tasks: PluginTaskHostAdapter;
  readonly threads: PluginThreadHost;
  readonly messaging: PluginMessagingHost;
  readonly streams: import('./streams.js').PluginStreams;
  /** Host-owned request endpoint and the sole token for this installed instance. */
  readonly external: { readonly endpoint: string; readonly token: string };
  /** Stable per-installation storage directory, supplied without a separate grant. */
  readonly dataPath: string;
  readonly log: (
    level: ModulePluginLogLevel,
    message: string,
    fields?: Readonly<Record<string, unknown>>,
  ) => void;
}

export interface PluginStopContext { readonly reason: string; }
export interface PluginPreStopContext extends PluginStopContext { /** Absolute Unix milliseconds. */ readonly deadline: number; }

export interface PluginModuleActivationShape {
  readonly streams?: import('./streams.js').PluginStreams;
  /** Single Host-to-plugin port for addressed and subscribed delivery. */
  deliver?(input: import('./delivery.js').PluginDeliveryInput): Promise<import('./delivery.js').PluginDeliveryReceipt>;
  /** Host-authenticated external request port selected by the installation token. */
  handle?(request: Readonly<Record<string, unknown>>): unknown | Promise<unknown>;
  readonly webhook?: import('./webhook.js').PluginWebhookSurface;
  configRefresh?(): void | Promise<void>;
  preStop?(context: PluginPreStopContext): void | Promise<void>;
  readonly actions: Readonly<Record<string, import('./feature-context.js').PluginActionHandler>>;
  stop(context: PluginStopContext): void | Promise<void>;
}
