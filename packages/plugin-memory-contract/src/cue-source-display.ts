import { z } from 'zod';
import { cueRecallSourceViewSchema } from './cue-recall-page.js';

const coordinate = z.string().trim().min(1).max(500);
const source = {
  anchor: coordinate,
  revision: coordinate,
};

export const cueSourceDisplayDispatchSchema = z
  .object({
    operation: z.literal('cue.source_display'),
    input: z.union([
      z
        .object({ kind: z.literal('availability'), family: z.enum(['event', 'profile', 'evidence']), ...source })
        .strict(),
      z
        .object({
          kind: z.literal('availability'),
          family: z.enum(['matter', 'thread_overview']),
          consumerCatId: coordinate,
          ...source,
        })
        .strict(),
      z
        .object({
          kind: z.literal('metadata'),
          family: z.enum(['event', 'matter', 'thread_overview']),
          ...source,
          cueId: coordinate,
          consumerCatId: coordinate,
        })
        .strict(),
    ]),
  })
  .strict();

export const cueSourceDisplayResultSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('available') }).strict(),
  z.object({ status: z.literal('metadata'), view: cueRecallSourceViewSchema }).strict(),
  z
    .object({
      status: z.literal('not_available'),
      invalidationReason: z
        .enum(['source_corrected', 'source_forgotten', 'scope_revoked', 'expired', 'superseded'])
        .optional(),
    })
    .strict(),
]);

export type CueSourceDisplayResult = z.infer<typeof cueSourceDisplayResultSchema>;
