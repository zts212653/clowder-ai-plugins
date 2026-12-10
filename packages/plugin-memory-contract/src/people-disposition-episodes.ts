import { z } from 'zod';
import { humanDispositionLedgerEntrySchema } from './human-disposition-feedback.js';

const reference = z.string().trim().min(1).max(500);
export const peopleDispositionCursorSchema = z.object({
  decidedAt: z.number().finite().nonnegative(),
  sourceRef: reference,
}).strict();

/** One physical People index window. Public filters and mixed-producer pagination belong to the route. */
export const peopleDispositionEpisodesDispatchSchema = z.object({
  operation: z.literal('people.disposition.episodes'),
  input: z.object({
    limit: z.number().int().min(1).max(500),
    subjectRef: reference.optional(),
    after: peopleDispositionCursorSchema.optional(),
  }).strict(),
}).strict();

const row = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ready'), entry: humanDispositionLedgerEntrySchema }).strict(),
  z.object({ status: z.literal('invariant'), cursor: peopleDispositionCursorSchema }).strict(),
]);

export const peopleDispositionEpisodesResultSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ready'),
    cursorState: z.enum(['start', 'absent', 'match', 'mismatch', 'invariant']),
    rows: row.array().max(500),
    hasMore: z.boolean(),
  }).strict(),
  z.object({ status: z.literal('not_available') }).strict(),
]);

export type PeopleDispositionCursor = z.infer<typeof peopleDispositionCursorSchema>;
export type PeopleDispositionEpisodesResult = z.infer<typeof peopleDispositionEpisodesResultSchema>;
