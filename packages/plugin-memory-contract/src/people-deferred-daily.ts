import { z } from 'zod';
import {
  type DeferredPersonMemoryReceipt,
  deferredPersonMemoryReceiptIdSchema,
} from './proactive-memory-deferred-receipt.js';

export const DEFERRED_PERSON_DAILY_BATCH_LIMIT = 8;
export const DEFERRED_PERSON_DAILY_CLAIM_LEASE_MS = 1_800_000;
export const deferredPersonDailyScheduleInputSchema = z.object({}).strict();
export const deferredPersonDailyOccurrenceSchema = z
  .object({ localDay: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) })
  .strict();
export const deferredPersonDailyListSchema = z.object({ limit: z.literal(DEFERRED_PERSON_DAILY_BATCH_LIMIT) }).strict();
const receipt = z.object({ receiptId: deferredPersonMemoryReceiptIdSchema }).strict();
export const deferredPersonDailyReceiptSchema = receipt;
export const deferredPersonDailyClaimRefSchema = receipt.extend({ claimId: z.string().min(1).max(240) });
export const deferredPersonDailyClaimSchema = deferredPersonDailyClaimRefSchema.extend({
  leaseMs: z.literal(DEFERRED_PERSON_DAILY_CLAIM_LEASE_MS),
});
export const deferredPersonDailyDeliverSchema = z
  .object({
    claims: deferredPersonDailyClaimRefSchema.array().min(1).max(DEFERRED_PERSON_DAILY_BATCH_LIMIT),
    content: z.string().min(1),
  })
  .strict();
export const deferredPersonDailyBindSchema = deferredPersonDailyClaimRefSchema.extend({
  messageId: z.string().min(1).max(240),
});
export const deferredPersonDailyScheduleResultSchema = z
  .object({
    processed: z.number().int().min(0).max(DEFERRED_PERSON_DAILY_BATCH_LIMIT),
  })
  .strict();

/** Match the exported calendar occurrence in the currently authorized household timezone. */
export function getDeferredPersonDailySlot(now: number, timeZone: string): string | null {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return values.hour === '04' && values.minute === '30' ? values.year + '-' + values.month + '-' + values.day : null;
}

/** Native storage and envelope delivery scoped by the one active declared schedule occurrence. */
export interface MemoryDeferredPersonDailyPort {
  scheduleScope(): Promise<{ ownerUserId: string; timeZone: string; now: number; scheduledAt?: number }>;
  openDailyOccurrence(input: z.infer<typeof deferredPersonDailyOccurrenceSchema>): Promise<boolean>;
  listReady(input: z.infer<typeof deferredPersonDailyListSchema>): Promise<readonly DeferredPersonMemoryReceipt[]>;
  expireClaim(input: z.infer<typeof deferredPersonDailyClaimRefSchema>): Promise<void>;
  admitProcessor(): Promise<{ catId: string; threadId: string } | null>;
  readReceipt(input: z.infer<typeof deferredPersonDailyReceiptSchema>): Promise<DeferredPersonMemoryReceipt | null>;
  claimReceipt(input: z.infer<typeof deferredPersonDailyClaimSchema>): Promise<DeferredPersonMemoryReceipt | null>;
  prepareReentry(
    input: z.infer<typeof deferredPersonDailyClaimRefSchema>,
  ): Promise<'prepared' | 'retry_later' | 'terminal'>;
  releaseClaim(input: z.infer<typeof deferredPersonDailyClaimRefSchema>): Promise<void>;
  deliver(input: z.infer<typeof deferredPersonDailyDeliverSchema>): Promise<{ messageId: string }>;
  bindProcessingMessage(input: z.infer<typeof deferredPersonDailyBindSchema>): Promise<boolean>;
}
