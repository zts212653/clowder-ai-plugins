import { z } from 'zod';

const present = z.string().refine((value) => value.trim().length > 0);
const timestamp = z.string().refine((value) => value.includes('T') && Number.isFinite(Date.parse(value)));
const sourceRef = z.object({
  threadId: present,
  messageId: present.optional(),
  sessionId: present.optional(),
  eventNo: z.number().int().nonnegative().optional(),
  invocationId: present.optional(),
  eventAt: z.number().finite().optional(),
}).strict();
const delta = z.object({
  kind: z.enum(['decision', 'correction', 'identity_relationship', 'open_loop', 'desire_cue']),
  destination: z.enum(['public_evidence', 'f255_private_cue']),
  normalizedClaim: present,
  reason: present,
  sourceRef,
  targetCatId: present.optional(),
}).strict();
const catId = present;
const householdLocalDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const batchInput = z.object({
  catId,
  householdLocalDate,
  createdAt: timestamp,
  budget: z.number().int().nonnegative(),
  outputs: delta.array(),
  sourceEventTimes: z.record(z.number().finite()).optional(),
}).strict();
const outputMetadata = z.object({
  outputId: present,
  ownerUserId: present,
  catId,
  producer: z.literal('f271-session-close-v1'),
  createdAt: timestamp,
});
const output = delta.merge(outputMetadata).extend({
  householdLocalDate,
  projectionState: z.enum(['pending', 'delivered']),
  projectionRef: present.optional(),
  deliveredAt: timestamp.optional(),
}).strict();
const delivered = outputMetadata.extend({
  projectionState: z.literal('delivered'),
  projectionRef: present,
  deliveredAt: timestamp,
}).strict();
const batchResult = z.object({
  accepted: output.array(),
  duplicates: z.object({ outputId: present, existingOutputId: present }).strict().array(),
  rejected: z.object({ outputId: present, reason: z.literal('budget_exhausted') }).strict().array(),
}).strict();

export const reflectionLedgerRequest = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('reflection.ledger.accept'), input: batchInput }).strict(),
  z.object({ operation: z.literal('reflection.ledger.pending'), input: z.object({ catId }).strict() }).strict(),
  z.object({
    operation: z.literal('reflection.ledger.deliver'),
    input: z.object({ catId, outputId: present, projectionRef: present, deliveredAt: timestamp }).strict(),
  }).strict(),
]);
export const reflectionLedgerResults = {
  'reflection.ledger.accept': batchResult,
  'reflection.ledger.pending': output.array(),
  'reflection.ledger.deliver': delivered,
};

export type ReflectionLedgerRequest = z.infer<typeof reflectionLedgerRequest>;
export type ReflectionSourceRef = z.infer<typeof sourceRef>;
export type ExtractedReflectionDelta = z.infer<typeof delta>;
export type ReflectionBatchInput = z.infer<typeof batchInput> & { ownerUserId: string };
export type ReflectionBatchResult = z.infer<typeof batchResult>;
export type ReflectionOutputRecord = z.infer<typeof output>;
export type ReflectionCueDeliveryRecord = z.infer<typeof delivered>;

export function buildReflectionSourceKey(source: ReflectionSourceRef): string {
  return JSON.stringify({
    threadId: source.threadId,
    ...(source.messageId ? { messageId: source.messageId } : {}),
    ...(source.sessionId ? { sessionId: source.sessionId } : {}),
    ...(source.eventNo != null ? { eventNo: source.eventNo } : {}),
    ...(source.invocationId ? { invocationId: source.invocationId } : {}),
  });
}

export function isEarlierReflectionSource(candidate: ReflectionSourceRef, existing: ReflectionSourceRef): boolean {
  if (candidate.eventAt !== undefined && existing.eventAt !== undefined) {
    if (candidate.eventAt !== existing.eventAt) return candidate.eventAt < existing.eventAt;
  } else if (candidate.sessionId === existing.sessionId && candidate.eventNo != null && existing.eventNo != null) {
    if (candidate.eventNo !== existing.eventNo) return candidate.eventNo < existing.eventNo;
  } else {
    return false;
  }
  return buildReflectionSourceKey(candidate).localeCompare(buildReflectionSourceKey(existing)) < 0;
}
