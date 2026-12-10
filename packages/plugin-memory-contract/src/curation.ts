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
