import { z } from 'zod';
import { personIdSchema } from './person-memory.js';

const reference = z.string().trim().min(1).max(500);
export const peopleRecallDisplayInputSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('label'), personId: personIdSchema }).strict(),
  z.object({ kind: z.literal('delivery'), personId: personIdSchema, revision: reference }).strict(),
  z.object({ kind: z.literal('availability'), personId: personIdSchema, revision: reference }).strict(),
]);
export const peopleRecallDisplayDispatchSchema = z.object({
  operation: z.literal('people.recall_display'),
  input: peopleRecallDisplayInputSchema,
}).strict();
export const peopleRecallDisplayResultSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ready'),
    displayName: z.string(),
    message: z.object({ threadId: reference, messageId: reference }).strict().nullable(),
  }).strict(),
  z.object({ status: z.literal('available') }).strict(),
  z.object({
    status: z.literal('not_available'),
    invalidationReason: z.enum(['source_forgotten', 'source_corrected', 'scope_revoked']).optional(),
  }).strict(),
  z.object({ status: z.literal('version_changed') }).strict(),
]);

export type PeopleRecallDisplayInput = z.infer<typeof peopleRecallDisplayInputSchema>;
export type PeopleRecallDisplayResult = z.infer<typeof peopleRecallDisplayResultSchema>;
