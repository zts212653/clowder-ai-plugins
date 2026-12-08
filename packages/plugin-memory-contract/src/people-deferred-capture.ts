import { z } from 'zod';
import { captureCandidateIdSchema } from './person-memory.js';
import { deferredPersonMemoryReceiptIdSchema, deferredPersonMemoryReceiptSchema } from './proactive-memory-deferred-receipt.js';

const clientRequestId = z.string().trim().min(1).max(200);
export const stageDeferredCaptureSchema = z.object({ clientRequestId, receipt: deferredPersonMemoryReceiptSchema }).strict();
export const stageDeferredCaptureResultSchema = z.union([
  z.object({
    outcome: z.enum(['created', 'replayed', 'deduped', 'confirmed']),
    receipt: deferredPersonMemoryReceiptSchema,
  }).strict(),
  z.object({ outcome: z.literal('already_proposed'), proposalId: captureCandidateIdSchema }).strict(),
  z.object({ outcome: z.literal('conflict') }).strict(),
]);
export const abortDeferredCaptureSchema = z.object({
  clientRequestId,
  receiptId: deferredPersonMemoryReceiptIdSchema,
  expectedRevision: z.string().regex(/^sha256:[a-f0-9]{64}$/),
}).strict();

export interface MemoryPeopleDeferredCapturePort {
  stageDeferredCapture(input: z.infer<typeof stageDeferredCaptureSchema>): Promise<
    z.infer<typeof stageDeferredCaptureResultSchema>
  >;
  abortDeferredCapture(input: z.infer<typeof abortDeferredCaptureSchema>): Promise<void>;
}
