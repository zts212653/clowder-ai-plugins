import { z } from 'zod';

const days = z.number().int().min(1).max(90);
const limit = z.number().int().min(1).max(500);
const count = z.number().int().nonnegative();
const text = z.string().nullable();
const window = z.object({ days, from: z.number().int(), to: z.number().int() });

export const memoryRecallLifecycleRequest = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('recall.ledger'), input: z.object({ days }).strict() }).strict(),
  z.object({ operation: z.literal('recall.lifecycle.three_axis'), input: z.object({ days }).strict() }).strict(),
  z
    .object({
      operation: z.literal('recall.lifecycle.verification_events'),
      input: z.object({ days, limit, targetAnchor: z.string().optional() }).strict(),
    })
    .strict(),
  z
    .object({
      operation: z.literal('recall.lifecycle.traces'),
      input: z
        .object({
          days,
          limit,
          kind: z.string().optional(),
          category: z.string().optional(),
          sourceFamily: z.string().optional(),
        })
        .strict(),
    })
    .strict(),
]);
export type MemoryRecallLifecycleRequest = z.infer<typeof memoryRecallLifecycleRequest>;
export interface MemoryRecallLifecycleSourcePort {
  admitRecallLifecycle(request: MemoryRecallLifecycleRequest): Promise<{ threadIds: string[] }>;
}

export const memoryRecallLedgerResult = window
  .extend({
    rows: z.array(
      z
        .object({
          source: z.string(),
          surface: text,
          presented: count,
          inspected: count,
          used: count,
        })
        .strict(),
    ),
  })
  .strict();

const axis = z
  .object({
    value: count,
    maturity: z.enum(['measured', 'estimated', 'lower-bound', 'no-data']),
    reason: text,
  })
  .strict();
export const memoryRecallLifecycleThreeAxisResult = window
  .extend({
    harmfulConsumption: axis,
    unmetDemandLowerBound: axis,
    attentionCost: axis,
  })
  .strict();

export const memoryRecallLifecycleVerificationEventsResult = window
  .extend({
    events: z.array(
      z
        .object({
          eventId: z.string(),
          target: text,
          claimKind: text,
          checkSource: text,
          observedAt: count,
          verdict: text,
          evidence: z.unknown().optional(),
        })
        .strict(),
    ),
  })
  .strict();

export const memoryRecallLifecycleTracesResult = window
  .extend({
    traces: z.array(
      z
        .object({
          traceId: z.string(),
          kind: z.string(),
          category: text,
          sourceFamily: z.string(),
          recallId: text,
          sourceEventId: text,
          threadId: text,
          targetAnchor: text,
          queryText: text,
          claimKind: text,
          checkSource: text,
          verdict: text,
          payload: z.unknown(),
          observedAt: count,
          createdAt: z.string(),
        })
        .strict(),
    ),
  })
  .strict();

export type MemoryRecallLedgerResult = z.infer<typeof memoryRecallLedgerResult>;
export type MemoryRecallLifecycleThreeAxisResult = z.infer<typeof memoryRecallLifecycleThreeAxisResult>;
export type MemoryRecallLifecycleVerificationEventsResult = z.infer<
  typeof memoryRecallLifecycleVerificationEventsResult
>;
export type MemoryRecallLifecycleTracesResult = z.infer<typeof memoryRecallLifecycleTracesResult>;
