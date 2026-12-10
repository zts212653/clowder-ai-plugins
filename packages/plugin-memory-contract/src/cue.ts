import { z } from 'zod';
import { cueEnvelopeV1Schema, memoryCueDocumentWindowRequestSchema } from './memory-cue.js';
import { matterOutputSchemas } from './matter.js';
import { memoryCueInvocationResult, memoryCueResolverFamilies } from './recall.js';

export * from './memory-cue.js';
export * from './memory-cue-context.js';

const count = z.number().int().nonnegative();
const id = z.string().min(1).max(500);

export const cueBatchReadDispatchSchema = z.object({
  operation: z.literal('cue.batch_read'),
  input: z.object({
    threadId: id,
    invocationIds: id.array().min(1).max(100),
    includeMatter: z.boolean().optional(),
  }).strict(),
}).strict();

const cueFailureShape = {
  status: z.union([z.literal(403), z.literal(404), z.literal(409), z.literal(503)]),
  error: z.string(),
};
export const cueInvocationAdmissionSchema = z.union([
  z.object({ status: z.literal(200), consumerCatIds: z.string().array().readonly() }).strict(),
  z.object(cueFailureShape).strict(),
]);
export type CueInvocationAdmission = z.infer<typeof cueInvocationAdmissionSchema>;

export const cueSourceSummaryInputSchema = z.object({
  resolverFamily: z.enum(memoryCueResolverFamilies),
  // Matter validates its raw coordinate before trimming other families for lookup.
  sourceAnchor: z.string().max(500).refine((anchor) => anchor.trim().length > 0),
}).strict();
export const cueSourceSummaryDispatchSchema = z.object({
  operation: z.literal('cue.source_summary'),
  input: cueSourceSummaryInputSchema,
}).strict();
export const cueSourceSummaryResultSchema = z.union([
  z.object({
    resolverFamily: cueSourceSummaryInputSchema.shape.resolverFamily,
    sourceAnchor: z.string(),
    counts: z.object({ presented: count, drilled: count, applied: count, dismissed: count }).strict(),
    latest: z.object({
      threadId: z.string(),
      invocationId: z.string(),
      presentedAt: z.number().finite(),
      outcome: memoryCueInvocationResult.element.shape.status,
    }).strict().nullable(),
  }).strict(),
  z.object({
    status: z.union([z.literal(403), z.literal(404), z.literal(503)]),
    error: z.string(),
  }).strict(),
]);
export type CueSourceSummaryResult = z.infer<typeof cueSourceSummaryResultSchema>;

const matterReadSummarySchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('current'), matterId: z.string(), title: z.string(), messageCount: count, summaryCount: count.optional() }).strict(),
  z.object({ status: z.literal('changed'), matterId: z.string() }).strict(),
  z.object({ status: z.literal('not_available') }).strict(),
]);
export const ownerCueEntrySchema = memoryCueInvocationResult.element.omit({ readDetails: true }).extend({
  matterRead: matterReadSummarySchema.optional(),
});
export type OwnerCueEntry = z.infer<typeof ownerCueEntrySchema>;
export const cueInvocationReadSchema = z.union([
  z.object({ invocationId: id, status: z.literal(200), cues: ownerCueEntrySchema.array() }).strict(),
  z.object({ invocationId: id, ...cueFailureShape }).strict(),
]);
export type CueInvocationRead = z.infer<typeof cueInvocationReadSchema>;

export const cueBatchReadResultSchema = z.object({
  threadId: id,
  invocations: cueInvocationReadSchema.array().max(100),
}).strict();

export const cueMatterReadDispatchSchema = z.object({
  operation: z.literal('cue.matter_read'),
  input: z.object({ threadId: id, invocationId: id, cueId: id, consumerCatId: id }).strict(),
}).strict();
export const cueMatterReadResultSchema = z.union([
  matterOutputSchemas['matter.read_receipt'],
  z.object(cueFailureShape).strict(),
]);

const handle = z.string().trim().min(1).max(2000);
const requestId = z.string().trim().min(1).max(200);
export const cuePrepareInputSchema = z.object({
  activity: z.enum(['html', 'video']),
  query: z.string().trim().min(1).max(500),
}).strict();
export const cueDrillInputSchema = z.object({
  handle, requestId, expectedRevision: z.string().min(1).max(300).optional(),
  window: memoryCueDocumentWindowRequestSchema.optional(),
}).strict();
export const cueOutcomeInputSchema = z.object({
  handle, requestId, outcome: z.enum(['applied', 'dismissed']),
}).strict();
export const cueToolDispatchSchema = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('cue.prepare'), input: cuePrepareInputSchema }).strict(),
  z.object({ operation: z.literal('cue.drill'), input: cueDrillInputSchema }).strict(),
  z.object({ operation: z.literal('cue.outcome'), input: cueOutcomeInputSchema }).strict(),
]);
const cueToolFailureSchema = z.object({
  status: z.union([z.literal(400), z.literal(404), z.literal(409), z.literal(410), z.literal(503)]),
  error: z.string(), details: z.string().optional(), retryable: z.boolean().optional(),
}).strict();
export const cuePrepareResultSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ok'),
    delivery: z.literal('unknown'),
    opportunityId: id,
    observedAt: count,
    activity: z.enum(['html', 'video']),
    discoveryVersion: id,
    sources: z.object({ sourceId: id }).strict().array(),
    pointers: z.object({
      cueId: id,
      whyNow: z.string(),
      association: z.object({ kind: z.literal('indexed_query_match'), queryDigest: z.string() }).strict(),
      source: cueEnvelopeV1Schema.innerType().shape.source,
      readRef: z.object({ kind: z.literal('cue'), handle, expectedRevision: id }).strict(),
      application: z.literal('not_supported').optional(),
    }).strict().array(),
  }).strict(),
  z.object({ status: z.literal('not_available'), delivery: z.literal('unknown'), pointers: z.tuple([]) }).strict(),
  z.object({ status: z.literal('cancelled'), delivery: z.literal('unknown'), pointers: z.tuple([]) }).strict(),
  z.object({ status: z.literal('source_unavailable'), delivery: z.literal('unknown'), pointers: z.tuple([]) }).strict(),
]);
export const cueDrillResultSchema = z.union([
  z.object({ status: z.literal('ok'), payload: z.unknown(),
    source: z.object({ family: cueEnvelopeV1Schema.innerType().shape.drill.shape.family, revision: id }).strict() }).strict(),
  cueToolFailureSchema,
]);
export const cueOutcomeResultSchema = z.union([
  z.object({
    status: z.literal('recorded'),
    outcome: z.enum(['applied', 'dismissed']),
    outcomeRef: z.object({ ownerFeatureId: z.literal('F287'), ownerStateRef: id, version: id }).strict(),
    settlement: z.literal('late_after_drill').optional(),
  }).strict(),
  cueToolFailureSchema,
]);
export * from './cue-recall-page.js';
export * from './cue-thread-overview.js';

export * from './cue-invocation.js';
export * from './cue-tool-source.js';
export * from './cue-source-display.js';
