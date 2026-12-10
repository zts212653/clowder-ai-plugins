import { z } from 'zod';

const coordinate = z.string().trim().min(1).max(500);
export const tasteCueDisplayDispatchSchema = z.object({
  operation: z.literal('taste.cue_display'),
  input: z.object({
    kind: z.enum(['metadata', 'availability']),
    anchor: coordinate,
    revision: coordinate,
  }).strict(),
}).strict();

export const tasteCueDisplayResultSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('available') }).strict(),
  z.object({
    status: z.literal('ready'),
    title: z.string().max(240).optional(),
    memoryId: z.string().regex(/^taste-[0-9a-f]{24}$/u).optional(),
    message: z.object({ threadId: coordinate, messageId: coordinate }).strict().nullable(),
  }).strict(),
  z.object({
    status: z.literal('not_available'),
    invalidationReason: z.enum(['source_forgotten', 'source_corrected', 'scope_revoked']).optional(),
  }).strict(),
]);

export type TasteCueDisplayResult = z.infer<typeof tasteCueDisplayResultSchema>;
