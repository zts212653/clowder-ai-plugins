/**
 * Structural Host surface contracts consumed by the `official.plans` builtin plugin.
 * Matches Clowder AI `ModulePluginHostShape` (`contractVersion: 0.4.0-candidate.0`).
 */

export type ModuleLogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface StorageEntry {
  readonly revision: number;
  readonly value: unknown;
}

export interface StorageCompareAndSetResult {
  readonly applied: boolean;
  readonly revision?: number;
}

export interface StorageHost {
  get(key: string): Promise<StorageEntry | undefined>;
  list?(): Promise<Readonly<Record<string, StorageEntry>>>;
  set?(key: string, value: unknown): Promise<{ readonly revision: number }>;
  compareAndSet(
    key: string,
    expectedRevision: number | null,
    value: unknown,
  ): Promise<StorageCompareAndSetResult>;
  delete?(key: string, expectedRevision?: number): Promise<{ readonly deleted: boolean }>;
}

export interface ThreadSummary {
  readonly id: string;
  readonly title: string | null;
  readonly projectPath?: string | null;
  readonly archived?: boolean;
  readonly updatedAt?: number | string;
}

export interface ThreadMessage {
  readonly id: string;
  readonly threadId?: string;
  readonly senderId?: string;
  readonly senderType?: string;
  readonly senderName?: string;
  readonly content?: string;
  readonly createdAt?: number | string;
}

export interface ThreadsHost {
  get(threadId: string): Promise<ThreadSummary | null>;
  list(options?: {
    readonly threadIds?: readonly string[];
    readonly limit?: number;
  }): Promise<readonly ThreadSummary[]>;
  readMessages?(
    threadId: string,
    options?: { readonly limit?: number },
  ): Promise<readonly ThreadMessage[]>;
  create?(input: {
    readonly title?: string;
    readonly projectRef?: string;
    readonly participantIds?: readonly string[];
  }): Promise<ThreadSummary>;
  addParticipants?(input: {
    readonly threadId: string;
    readonly participantIds: readonly string[];
  }): Promise<unknown>;
}

export interface MessagingHost {
  get?(messageId: string): Promise<ThreadMessage | null>;
  send(input: {
    readonly threadId: string;
    readonly content: string;
    readonly identityId?: string;
    readonly replyToMessageId?: string;
    readonly mentionIds?: readonly string[];
  }): Promise<{ readonly messageId?: string; readonly id?: string }>;
}

export interface MemberSummary {
  readonly id: string;
  readonly name?: string;
  readonly displayName?: string;
  readonly handle?: string;
  readonly available?: boolean;
  /** Optional highest window usage percentage (0-100) if exposed by Host. */
  readonly quotaPercent?: number;
}

export interface MembersHost {
  list(): Promise<readonly MemberSummary[]>;
  get(id: string): Promise<MemberSummary | null>;
}

export interface ConfigHost {
  get(key: string): Promise<unknown>;
}

export interface ModuleHost {
  readonly pluginInstanceId: string;
  readonly dataPath: string;
  readonly config?: ConfigHost;
  readonly storage: StorageHost;
  readonly threads?: ThreadsHost;
  readonly messaging?: MessagingHost;
  readonly members?: MembersHost;
  log(level: ModuleLogLevel, message: string, fields?: Readonly<Record<string, unknown>>): void;
}

export interface OwnerHttpContext {
  readonly kind?: 'owner-http-request' | string;
  readonly userId?: string;
  readonly ownerUserId?: string;
  readonly pluginInstanceId?: string;
  readonly operation?: 'read' | 'write';
  readonly signal?: AbortSignal;
  assertCurrent?(): Promise<void>;
}

export interface ActionCallerContext {
  readonly userId?: string;
  readonly ownerUserId?: string;
  readonly ownerId?: string;
  readonly catId?: string;
  readonly memberId?: string;
  readonly actorId?: string;
  readonly threadId?: string;
  readonly messageId?: string;
  readonly isOwner?: boolean;
  readonly kind?: string;
}

export interface HttpWebhookRequest {
  readonly method?: string;
  readonly path?: string;
  readonly query?: Readonly<Record<string, unknown>>;
  readonly body?: unknown;
  readonly headers?: Readonly<Record<string, unknown>>;
}

export interface HttpWebhookResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export type ModuleActionHandler = (
  input: unknown,
  native?: unknown,
  hostContext?: unknown,
) => Promise<unknown>;

export interface ModuleActivation {
  readonly actions: Readonly<Record<string, ModuleActionHandler>>;
  readonly webhook?: {
    handle(
      input: { readonly contributionId: string; readonly request: unknown },
      context?: OwnerHttpContext,
    ): Promise<HttpWebhookResponse>;
  };
  configRefresh?(): void | Promise<void>;
  stop(options?: { readonly reason?: string }): void | Promise<void>;
}

export interface ModuleDefinition {
  start(host: ModuleHost): Promise<ModuleActivation>;
}

export interface ModuleEntrypoint {
  create(manifest: unknown): ModuleDefinition;
}
