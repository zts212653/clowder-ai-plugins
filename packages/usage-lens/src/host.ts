import type { TokenUsage, ToolCounts } from './model.js';

/**
 * The Host surface this builtin module consumes. These are structural types for
 * the approved Host contract; the package intentionally has no SDK dependency,
 * because a public builtin package must ship a publisher lock over exact
 * registry versions and the SDK candidate is not published yet.
 */
export interface UsageHostRow {
  readonly invocationId: string;
  readonly threadId: string;
  readonly catId: string;
  readonly model: string;
  readonly provider: string;
  readonly carrier: string;
  readonly accountRef?: string;
  readonly intent: 'execute' | 'ideate' | 'compact';
  readonly status: 'succeeded' | 'failed' | 'canceled';
  readonly usage: TokenUsage;
  readonly toolCounts?: ToolCounts;
  readonly recordedAt: number;
}

export interface UsageFilter {
  readonly threadId?: string;
  readonly catId?: string;
  readonly sinceMs?: number;
  readonly untilMs?: number;
  readonly cursor?: string;
  readonly limit?: number;
}

export interface UsageHost {
  listInvocations(filter: UsageFilter): Promise<{
    readonly items: readonly UsageHostRow[];
    readonly nextCursor?: string;
  }>;
}

export interface StorageEntry {
  readonly revision: number;
  readonly value: unknown;
}

export interface StorageHost {
  get(key: string): Promise<StorageEntry | undefined>;
  compareAndSet(key: string, expectedRevision: number | null, value: unknown): Promise<{ readonly applied: boolean }>;
}

export interface ThreadSummary {
  readonly id: string;
  readonly title: string | null;
}

export interface ThreadsHost {
  list(options: { readonly threadIds: readonly string[] }): Promise<readonly ThreadSummary[]>;
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface ModuleHost {
  readonly pluginInstanceId: string;
  readonly dataPath: string;
  readonly usage?: UsageHost;
  readonly storage: StorageHost;
  readonly threads: ThreadsHost;
  log(level: LogLevel, message: string, fields?: Record<string, unknown>): void;
}

/** Host-authenticated owner HTTP facts; the only way to read usage. */
export interface OwnerHttpContext {
  readonly kind: 'owner-http-request';
  readonly userId: string;
  readonly pluginInstanceId: string;
  readonly operation: 'read' | 'write';
  readonly signal?: AbortSignal;
  assertCurrent(): Promise<void>;
}

export interface ModuleActivation {
  readonly actions: Readonly<Record<string, (input: unknown, native?: unknown, hostContext?: unknown) => Promise<unknown>>>;
  stop(options?: { readonly reason?: string }): void;
}

export interface ModuleDefinition {
  start(host: ModuleHost): Promise<ModuleActivation>;
}

export interface ModuleEntrypoint {
  create(manifest: unknown): ModuleDefinition;
}
