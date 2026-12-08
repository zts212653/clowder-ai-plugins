import { z } from 'zod';

export const peopleDeferredScanRequestSchema = z.object({ cursor: z.string().regex(/^\d{1,20}$/) }).strict();
export const peopleDeferredScanResultSchema = z.object({
  nextCursor: z.string().regex(/^\d{1,20}$/).nullable(),
  records: z.string().array().readonly(),
}).strict();

export interface MemoryPeopleDeferredReadPort {
  /** Return one old, owner-scoped Redis SCAN window without skipping overshoot. */
  scanOwnerDeferredReceipts(input: z.infer<typeof peopleDeferredScanRequestSchema>): Promise<
    z.infer<typeof peopleDeferredScanResultSchema>
  >;
}
