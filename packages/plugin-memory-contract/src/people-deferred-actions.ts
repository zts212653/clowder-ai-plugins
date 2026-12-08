import { z } from 'zod';
import { deferredPersonMemoryReceiptIdSchema, deferredPersonMemoryReceiptSchema } from './proactive-memory-deferred-receipt.js';

const receiptId = deferredPersonMemoryReceiptIdSchema;
const revision = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const requestId = z.string().min(32).max(200).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const expectedRaw = z.string().min(1);
export const peopleOwnerDeferredActionInputSchema = z.object({
  action: z.enum(['withdraw', 'forget']), receiptId, requestId, expectedRevision: revision, confirmed: z.literal(true),
}).strict();
export const ownerDeferredReceiptReadSchema = z.object({ receiptId }).strict();
export const ownerDeferredReceiptReadResultSchema = z.object({
  raw: expectedRaw.nullable(),
  lineageInvalidationAvailable: z.boolean(),
}).strict();
const scope = { receiptId, requestId, expectedRevision: revision, expectedRaw };
export const ownerDeferredReceiptCommitSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('withdraw'), ...scope, updatedReceipt: deferredPersonMemoryReceiptSchema }).strict(),
  z.object({ kind: z.literal('prepare_forget'), ...scope, updatedReceipt: deferredPersonMemoryReceiptSchema }).strict(),
  z.object({ kind: z.literal('finish_forget'), ...scope, ownerForgetRequestId: requestId }).strict(),
]);
export const ownerDeferredReceiptInvalidationSchema = z.object({
  receiptId, requestId, expectedRaw, reason: z.enum(['superseded', 'source_forgotten']),
}).strict();
export type OwnerDeferredReceiptCommit = z.infer<typeof ownerDeferredReceiptCommitSchema>;

export interface MemoryPeopleDeferredActionsPort {
  readOwnerDeferredReceipt(input: z.infer<typeof ownerDeferredReceiptReadSchema>): Promise<
    z.infer<typeof ownerDeferredReceiptReadResultSchema>
  >;
  commitOwnerDeferredReceipt(input: OwnerDeferredReceiptCommit): Promise<string>;
  invalidateOwnerDeferredReceipt(input: z.infer<typeof ownerDeferredReceiptInvalidationSchema>): Promise<void>;
}
