import { z } from 'zod';
import { captureCandidateIdSchema } from './person-memory.js';
import {
  deferredPersonMemoryReceiptIdSchema,
  deferredPersonMemoryReceiptSchema,
  deferredWriteOpportunityReceiptV1Schema,
  writeOpportunityLineageV1Schema,
} from './proactive-memory-deferred-receipt.js';

const clientRequestId = z.string().trim().min(1).max(200);
const proofRef = z.string().min(1).max(256);
const receiptId = deferredPersonMemoryReceiptIdSchema;
export const stageDeferredCaptureSchema = z
  .object({ clientRequestId, receipt: deferredPersonMemoryReceiptSchema, proofRef: proofRef.optional() })
  .strict();
export const stageDeferredCaptureResultSchema = z.union([
  z
    .object({
      outcome: z.enum(['created', 'replayed', 'deduped', 'confirmed', 'rearmed']),
      receipt: deferredPersonMemoryReceiptSchema,
    })
    .strict(),
  z.object({ outcome: z.literal('already_proposed'), proposalId: captureCandidateIdSchema }).strict(),
  z.object({ outcome: z.enum(['conflict', 'not_available']) }).strict(),
]);
export const abortDeferredCaptureSchema = z
  .object({
    clientRequestId,
    receiptId: deferredPersonMemoryReceiptIdSchema,
    expectedRevision: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    proofRef: proofRef.optional(),
  })
  .strict();

export const bindDeferredCaptureReentrySchema = z.object({ receiptId, claimId: z.string().min(1).max(240) }).strict();
export const rearmDeferredCaptureSchema = bindDeferredCaptureReentrySchema.extend({
  proofRef,
  dedupeHash: z.string().regex(/^[a-f0-9]{64}$/),
  writeOpportunityLineage: writeOpportunityLineageV1Schema,
  writeOpportunityReceipt: deferredWriteOpportunityReceiptV1Schema,
});

export interface MemoryPeopleDeferredCapturePort {
  bindDeferredCaptureReentry?(input: z.infer<typeof bindDeferredCaptureReentrySchema>): Promise<boolean>;
  rearmDeferredCapture?(
    input: z.infer<typeof rearmDeferredCaptureSchema>,
  ): Promise<z.infer<typeof stageDeferredCaptureResultSchema>>;
  stageDeferredCapture(
    input: z.infer<typeof stageDeferredCaptureSchema>,
  ): Promise<z.infer<typeof stageDeferredCaptureResultSchema>>;
  abortDeferredCapture(input: z.infer<typeof abortDeferredCaptureSchema>): Promise<void>;
}
