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
  /** Canonical Host project reference (`PluginThreadSummary.projectRef`). */
  readonly projectRef?: string | null;
  /** Optional legacy/fixture alias; Host contract supplies `projectRef`. */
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
  /** Canonical Host message timestamp (`PluginThreadMessage.timestamp`). */
  readonly timestamp?: number;
  /** Optional legacy/fixture alias; Host contract supplies `timestamp`. */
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
    readonly title: string;
    readonly parentThreadId?: string;
    readonly projectRef?: string;
    readonly participants?: readonly string[];
  }): Promise<ThreadSummary>;
  addParticipants?(input: {
    readonly threadId: string;
    readonly catIds: readonly string[];
  }): Promise<unknown>;
}

export interface MessageDraftPayload {
  readonly provenance: {
    readonly epistemicStatus: 'observation' | 'inference' | 'proposal' | 'decision';
  };
  readonly elements: readonly {
    readonly elementId: string;
    readonly kind: 'text';
    readonly payload: { readonly text: string };
  }[];
}

export interface MessagingSendInput {
  readonly threadId: string;
  readonly idempotencyKey: string;
  readonly identity?: string;
  readonly wake?: 'auto' | { readonly catId: string; readonly exact?: true };
  readonly replyTo?: string;
  readonly payload: MessageDraftPayload;
}

export interface MessagingHost {
  get?(messageId: string): Promise<ThreadMessage | null>;
  send(input: MessagingSendInput): Promise<{ readonly messageId?: string; readonly id?: string }>;
}

export interface MemberSummary {
  /** Canonical Host member identifier (`PluginMember.catId`). */
  readonly catId?: string;
  /** Optional legacy/fixture alias; Host contract supplies `catId`. */
  readonly id?: string;
  readonly name?: string;
  readonly displayName?: string;
  readonly nickname?: string;
  readonly handle?: string;
  readonly defaultModel?: string;
  readonly available?: boolean;
  /** Optional highest window usage percentage (0-100) if exposed by Host. */
  readonly quotaPercent?: number;
}

export function memberRecordId(member: MemberSummary): string | undefined {
  const raw = member.catId ?? member.id;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed || undefined;
}

export interface MembersHost {
  list(): Promise<readonly MemberSummary[]>;
  get(catId: string): Promise<MemberSummary | null>;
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
  readonly originTriggerMessageId?: string;
  readonly source?: {
    readonly kind?: 'primary' | 'adopted_hold' | string;
    readonly sourceMessageId?: string;
    readonly holdTaskId?: string;
  };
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
