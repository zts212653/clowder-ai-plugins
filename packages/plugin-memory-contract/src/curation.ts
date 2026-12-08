import { z } from 'zod';
import { vectorWriteModel } from './maintenance.js';

const empty = z.object({}).strict();
export const curationConfigInputSchema = z.object({
  enabled: z.boolean(),
  curatorCatId: z.string().trim().min(1).max(100).optional(),
}).strict();

export const curationDispatchSchema = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('curation.config.get'), input: empty }).strict(),
  z.object({ operation: z.literal('curation.config.set'), input: curationConfigInputSchema }).strict(),
  z.object({ operation: z.literal('curation.status'), input: empty }).strict(),
]);

export const curationConfigResultSchema = z.object({
  enabled: z.boolean(),
  startedAt: z.number().nullable(),
  curatorCatId: z.string(),
  modelLabel: z.string(),
  systemThreadId: z.string(),
}).strict();

export const curationStatusResultSchema = curationConfigResultSchema.extend({
  entries: z.array(z.object({
    id: z.string(),
    threadId: z.string(),
    title: z.string(),
    summary: z.string(),
    modelId: z.string(),
    messageCount: z.number().int().nonnegative(),
    generatedAt: z.string(),
  }).strict()),
});

export const curationOperationErrorSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal(400),
    error: z.literal('Unavailable curation member'),
    code: z.literal('CURATION_MEMBER_UNAVAILABLE'),
  }).strict(),
  z.object({
    status: z.literal(503),
    error: z.enum(['Curation setting could not be saved', 'Recent curation unavailable']),
  }).strict(),
]);

export const curationSetResultSchema = z.union([curationConfigResultSchema, curationOperationErrorSchema]);
export const curationReadStatusResultSchema = z.union([curationStatusResultSchema, curationOperationErrorSchema]);

export const curationScheduleInputSchema = z.object({
  kind: z.enum(['summary-compact', 'thread-overview-backfill']),
}).strict();

export type CurationConfigInput = z.infer<typeof curationConfigInputSchema>;
export type CurationConfigResult = z.infer<typeof curationConfigResultSchema>;
export type CurationStatusResult = z.infer<typeof curationStatusResultSchema>;
export type CurationSetResult = z.infer<typeof curationSetResultSchema>;
export type CurationReadStatusResult = z.infer<typeof curationReadStatusResultSchema>;

export interface CurationStoredPreference {
  readonly enabled?: boolean;
  readonly startedAt?: number;
  readonly curatorCatId?: string;
}

export interface CurationThread {
  readonly id: string;
  readonly title: string;
  readonly createdAt: number;
  readonly systemKind?: string;
}

export interface CurationMessageFrame {
  readonly id: string;
  readonly heading: string;
  readonly parts: readonly { readonly heading: string; readonly text: string }[];
}

export interface CurationReadBatch {
  readonly messages: readonly CurationMessageFrame[];
  readonly scannedMessages: readonly { readonly id: string; readonly cursor: string; readonly tokenCount: number }[];
  readonly scanIncomplete: boolean;
}

export interface CurationNativeUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
  readonly cacheReadTokens?: number;
}

export const curationDocumentEmbeddingSchema = z.object({
  bindingId: z.string().min(1),
  model: vectorWriteModel,
  vector: z.array(z.number().finite()),
}).strict();
export type CurationDocumentEmbedding = z.infer<typeof curationDocumentEmbeddingSchema>;

/** Each call must use activation/call authorization and a Host-pinned owner. */
export interface CurationSourcePort {
  readPreference(): Promise<{
    stored?: CurationStoredPreference;
    defaultEnabled: boolean;
    defaultCuratorCatId: string;
  }>;
  writePreference(value: CurationStoredPreference & { enabled: boolean }): Promise<void>;
  describeMember(input: { catId: string }): Promise<{ modelLabel: string; curationAvailable: boolean }>;
  operationsThread(input: { ensure: boolean }): Promise<string>;
  listThreads(): Promise<readonly CurationThread[]>;
  readThread(input: { threadId: string }): Promise<CurationThread | null>;
  hasStatusSource(input: { threadId: string; messageId: string }): Promise<boolean>;
  hasReadableSource(input: { threadId: string; messageId: string }): Promise<boolean>;
  /** Denies ordinary plugin calls. Provides scheduler authority for the current activation. */
  scheduleScope(): Promise<{ timeZone: string }>;
  lastActivity(input: { threadId: string }): Promise<number | null>;
  latestCursor(input: { threadId: string }): Promise<string | null>;
  canonicalizeCursor(input: { threadId: string; cursor: string }): Promise<string | null>;
  /** Return rows in canonical cursor order. A historical batch ends at or before until. */
  readBatch(input: {
    threadId: string;
    after: string | null;
    limit: number;
    startedAt?: number;
    until?: string | null;
  }): Promise<CurationReadBatch>;
  resolveProvider(input: {
    threadId: string;
    curatorCatId: string;
  }): Promise<{ identity: string; modelId: string }>;
  invokeNative(input: {
    threadId: string;
    curatorCatId: string;
    providerIdentity: string;
    prompt: string;
    instructions: string;
    sessionId?: string;
  }): Promise<{
    text: string;
    success: boolean;
    modelId: string;
    sessionId?: string;
    usage?: CurationNativeUsage;
  }>;
  publishAttempt(input: { content: string; usage: CurationNativeUsage; messageCount: number; elapsedMs: number; success: boolean }): Promise<void>;
  /** Encode the canonical document using the current authorized scheduler binding. */
  encodeCurationDocument(input: { anchor: string; text: string }): Promise<CurationDocumentEmbedding | null>;
  /** Reassert the same scheduler and source access, and check that the encoding binding is still current. */
  isCurationEmbeddingCurrent(input: { anchor: string; bindingId: string }): Promise<boolean>;
}
