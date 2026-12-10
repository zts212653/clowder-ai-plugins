import { z } from 'zod';

const messageId = z.string().min(1).max(256);
const blockId = z.string().min(1).max(128);
const threadId = z.string().min(1).max(256);
const publicationRef = z.string().regex(/^message-search-answer:[a-f0-9]{64}$/);
const responseDigest = z.string().regex(/^[a-f0-9]{64}$/);
const responseJson = z.string().min(1).max(24_000);
const projected = z
  .object({
    responseJson,
    changedSources: z.number().int().min(0).max(20),
    decisionUpdated: z.boolean(),
    readRefs: z
      .object({
        kind: z.literal('message'),
        threadId: z.string().min(1).max(2048),
        messageId: z.string().min(1).max(2048),
        expectedRevision: z.string().min(1).max(300),
      })
      .strict()
      .array()
      .max(20)
      .optional(),
  })
  .strict();

export const memorySearchAnswerReadInputSchema = z.object({ messageId, blockId }).strict();
export const memorySearchAnswerReadDispatchSchema = z
  .object({
    operation: z.literal('search.answer.read'),
    input: memorySearchAnswerReadInputSchema,
  })
  .strict();
export const memorySearchAnswerCardSchema = z
  .object({
    threadId,
    publicationRef,
    responseDigest,
    forwardedFromMessageId: messageId.optional(),
  })
  .strict();
export const memorySearchAnswerProofInputSchema = memorySearchAnswerReadInputSchema.extend({
  publicationRef,
  responseDigest,
  targetThreadId: threadId,
  boundMessageId: messageId,
  boundBlockId: blockId,
  responseJson,
});
export const memorySearchAnswerProofResultSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('denied') }).strict(),
  projected.extend({ status: z.literal('verified') }),
]);
export const memorySearchAnswerReadResultSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('unavailable') }).strict(),
  projected.extend({ status: z.literal('available'), publicationRef, createdAt: z.number().int().nonnegative() }),
]);
export type MemorySearchAnswerReadResult = z.infer<typeof memorySearchAnswerReadResultSchema>;

export interface MemorySearchAnswerReadPort {
  /** Projects only the caller's current immutable message/card binding, under the exact admitted route. */
  admitAnswerCard(
    input: z.infer<typeof memorySearchAnswerReadInputSchema>,
  ): Promise<z.infer<typeof memorySearchAnswerCardSchema> | null>;
  /** Proves canonical bindings and quote/source facts under the Host's selected-source read fence. */
  proveAnswerSnapshot(
    input: z.infer<typeof memorySearchAnswerProofInputSchema>,
  ): Promise<z.infer<typeof memorySearchAnswerProofResultSchema>>;
}
