import { z } from 'zod';
import { matterOutputSchemas } from './matter.js';
import { memoryCueInvocationResult } from './recall.js';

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
