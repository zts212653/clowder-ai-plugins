import { z } from 'zod';
import { memoryCueResolverFamilies, memoryCueInvocationResult, memoryRecallStatsResult } from './recall.js';

const count = z.number().int().nonnegative();
const id = z.string().min(1).max(4000);
const pageCursor = z.object({ to: count, at: count, key: id }).strict();
export const cueRecallPageInputSchema = z.object({
  days: z.enum(['0', '7', '14', '30']),
  threadId: id.optional(),
  source: z.enum(['all', 'pull', 'push']),
  catId: z.string().min(1).max(120).optional(),
  limit: z.number().int().min(1).max(100),
  cursor: pageCursor.optional(),
}).strict();
export const cueRecallPageDispatchSchema = z.object({
  operation: z.literal('cue.recall_page'), input: cueRecallPageInputSchema,
}).strict();

export const cueRecallSourceViewSchema = z.object({
  title: z.string().optional(),
  titleStatus: z.literal('unavailable').optional(),
  kind: z.string().optional(),
  href: z.string().nullable(),
  memoryHref: z.string().nullable().optional(),
  messageHref: z.string().nullable().optional(),
  profileMemoryId: z.string().optional(),
  sourceUnavailableReason: z.enum(['source_corrected', 'source_forgotten', 'scope_revoked']).optional(),
}).strict();

export const cueRecallMetadataInputSchema = z.object({
  threadId: id, invocationId: id, cueId: id,
  resolverFamily: z.enum(memoryCueResolverFamilies),
  sourceAnchor: id, sourceRevision: id, consumerCatId: id,
}).strict();

const recallThreadSource = z.object({ threadId: id }).strict();
export const cueRecallThreadInputSchema = recallThreadSource;
export const cueRecallRepliesInputSchema = recallThreadSource.extend({ limit: z.literal(500) });
export const cueRecallReplyProjectionSchema = z.object({
  id,
  catId: z.string().nullable().optional(),
  timestamp: count.optional(),
  timelineOrderAt: count.optional(),
  extra: z.object({
    isExplicitPost: z.boolean().optional(),
    stream: z.object({ invocationId: z.string().optional(), turnInvocationId: z.string().optional() }).strict().optional(),
  }).strict().optional(),
}).strict();
const listedThread = z.object({ id, title: z.string() }).strict();
const threadDetail = z.object({ title: z.string().optional() }).strict();
export type CueRecallSourceView = z.infer<typeof cueRecallSourceViewSchema>;

export interface MemoryRecallPageSourcePort {
  listRecallThreads(): Promise<readonly z.infer<typeof listedThread>[]>;
  readRecallThread(input: z.infer<typeof cueRecallThreadInputSchema>): Promise<z.infer<typeof threadDetail> | null>;
  readRecallReplies(input: z.infer<typeof cueRecallRepliesInputSchema>): Promise<readonly z.infer<typeof cueRecallReplyProjectionSchema>[]>;
  readRecallCueMetadata(input: z.infer<typeof cueRecallMetadataInputSchema>): Promise<CueRecallSourceView | null>;
}

const pageEventResult = cueRecallSourceViewSchema.omit({ kind: true }).extend({
  anchor: z.string(),
  sourceType: z.string().optional(),
  consumed: z.boolean().optional(),
});
const event = z.object({
  id: z.string(), catId: z.string().optional(), invocationId: z.string().optional(), sourceEventId: z.string().optional(),
  cueId: z.string().optional(), sourceRevision: z.string().optional(), resolverFamily: z.enum(memoryCueResolverFamilies).optional(),
  toolName: z.string().optional(), query: z.string(), mode: z.string().optional(), scope: z.string().optional(),
  timestamp: count, source: z.enum(['pull', 'push']), pushSurface: z.string().optional(), inspected: z.boolean().optional(),
  consumedCount: count.optional(), resultCount: count.optional(), resultStatus: z.string().optional(),
  cueStatus: memoryCueInvocationResult.element.shape.status.optional(),
  results: pageEventResult.array(),
}).strict();
const reply = z.object({
  threadId: id, messageId: id, catId: id, invocationId: id, parentInvocationId: id.optional(), timestamp: count,
}).strict();
const replyCursor = z.object({ timestamp: count, messageId: id }).strict();
export const cueRecallPageResultSchema = z.object({
  days: z.union([z.literal(0), z.literal(7), z.literal(14), z.literal(30)]), from: count, to: count,
  readStatus: z.enum(['ready', 'partial']),
  records: z.object({ threadId: id, threadTitle: z.string(), event }).strict().array(),
  replies: reply.array(), replyCursors: z.record(replyCursor.nullable()),
  next: pageCursor.nullable(),
}).strict();
export const cueRecallPageResponseSchema = z.union([
  cueRecallPageResultSchema,
  z.object({ status: z.union([z.literal(403), z.literal(503)]), error: z.string() }).strict(),
]);
export type CueRecallPageResult = z.infer<typeof cueRecallPageResultSchema>;

export const cueRecallPageStatsDispatchSchema = z.object({
  operation: z.literal('cue.recall_page_stats'),
  input: z.object({ days: z.enum(['7', '14', '30']) }).strict(),
}).strict();
export const cueRecallPageStatsResponseSchema = z.union([
  z.object({
    days: z.union([z.literal(7), z.literal(14), z.literal(30)]), from: count, to: count, rows: memoryRecallStatsResult,
  }).strict(),
  z.object({ status: z.union([z.literal(403), z.literal(503)]), error: z.string() }).strict(),
]);
