import { z } from 'zod';

export const queryReplayInputSchema = z.object({
  captureId: z.number().finite().refine((value) => value !== 0),
}).strict();

export const queryReplayDispatchSchema = z.object({
  operation: z.literal('f163.query_replay'),
  input: queryReplayInputSchema,
}).strict();

const replayParams = z.object({
  scope: z.enum(['docs', 'memory', 'threads', 'sessions', 'all']).optional(),
  dimension: z.enum(['library', 'collection', 'project', 'global', 'all']).optional(),
  collections: z.string().array().optional(),
}).strict();

const count = z.number().int().nonnegative();
const group = z.object({ collectionId: z.string(), anchors: z.string().array() }).strict();

export const resolveQueryReplayInputSchema = z.object({
  captureId: queryReplayInputSchema.shape.captureId,
  query: z.string(),
  options: replayParams.extend({ limit: z.number().finite().optional() }),
  capturedCollectionIds: z.string().array().nonempty(),
}).strict();

export const resolveQueryReplayResultSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ready'),
    resolverVersion: z.string().optional(),
    collectionGroups: group.array(),
  }).strict(),
  z.object({ status: z.literal('forbidden') }).strict(),
  z.object({ status: z.literal('unavailable') }).strict(),
]);

export type ResolveQueryReplayInput = z.infer<typeof resolveQueryReplayInputSchema>;
export type ResolveQueryReplayResult = z.infer<typeof resolveQueryReplayResultSchema>;

export interface QueryReplaySourcePort {
  admitQueryReplay(input: { captureId: number }): Promise<boolean>;
  /** Host admits the exact owner replay and freshly authorizes capture and output collection IDs. */
  resolveQueryReplay(input: ResolveQueryReplayInput): Promise<ResolveQueryReplayResult>;
}

export const queryReplayResultSchema = z.object({
  captureId: queryReplayInputSchema.shape.captureId,
  capturedAt: z.string(),
  query: z.string(),
  params: replayParams,
  resolverVersions: z.object({
    captured: z.string(),
    replayed: z.string(),
    comparable: z.boolean(),
  }).strict(),
  perCollection: z.object({
    collectionId: z.string(),
    captured: count,
    replayed: count,
    overlap: z.string().array(),
    added: z.string().array(),
    removed: z.string().array(),
  }).strict().array(),
  aggregated: z.object({
    capturedAnchors: z.string().array(),
    replayedAnchors: z.string().array(),
    jaccardSimilarity: z.number().min(0).max(1),
  }).strict(),
}).strict();

export const queryReplayResponseSchema = z.union([
  queryReplayResultSchema,
  z.object({
    status: z.union([z.literal(403), z.literal(404), z.literal(422), z.literal(500), z.literal(503)]),
    error: z.string(),
  }).strict(),
]);

export type QueryReplayResponse = z.infer<typeof queryReplayResponseSchema>;
