import { z } from 'zod';
import { captureCandidateIdSchema } from './person-memory-base.js';
import {
  deferredPersonMemoryReceiptIdSchema,
  deferredPersonMemoryClerkDispositionInputSchema,
  deferredWriteOpportunitySourceRefV1Schema,
  writeOpportunityLineageV1Schema,
  writeOpportunityRefV1Schema,
} from './proactive-memory-deferred-receipt.js';

const instant = z.number().int().nonnegative();
const scopeId = z.string().trim().min(1).max(240);
const proofRef = z.string().min(1).max(256);
const reason = z.string().min(1).max(256);
const delivered = writeOpportunityLineageV1Schema
  .extend({
    v: z.literal(1),
    ownerUserId: scopeId,
    invocationId: scopeId,
    consumerCatId: scopeId,
    threadId: scopeId,
    eligibleAt: instant,
    expiresAt: instant,
    presentedAt: instant,
    rearmPredicate: z.literal('next_eligible_owner_context_after_defer'),
    destinationProposalContract: z.literal('F276.CaptureCandidate.v1'),
    sourceRefs: deferredWriteOpportunitySourceRefV1Schema.array().min(1).max(8),
  })
  .strip()
  .refine((record) => record.expiresAt > record.eligibleAt);

export const peopleOpportunityBindingRequestSchema = z
  .object({
    kind: z.enum(['propose', 'defer', 'abstain']),
    ref: writeOpportunityRefV1Schema.optional(),
  })
  .strict();
export const peopleOpportunityBindingSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('absent'), recordedAt: instant }).strict(),
  z.object({ status: z.literal('rejected'), reason }).strict(),
  z.object({ status: z.literal('resolved'), proofRef, recordedAt: instant, record: delivered }).strict(),
]);
export const peopleOpportunityDispositionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('propose'), proofRef, proposalId: captureCandidateIdSchema }).strict(),
  z.object({ kind: z.literal('defer'), proofRef, receiptId: deferredPersonMemoryReceiptIdSchema }).strict(),
  z.object({ kind: z.literal('abstain'), proofRef, reasonCode: reason }).strict(),
]);
export const peopleOpportunityDispositionResultSchema = z.union([
  z
    .object({ status: z.enum(['recorded', 'generation_conflict', 'authority_unavailable', 'ledger_unavailable']) })
    .strict(),
  z.object({ status: z.literal('disposition_rejected'), reason }).strict(),
]);
export const peopleOpportunityInvalidationSchema = z
  .object({ proofRef, reason: z.literal('source_corrected') })
  .strict();
export type PeopleOpportunityBinding = z.infer<typeof peopleOpportunityBindingSchema>;
export type PeopleOpportunityBindingRequest = z.infer<typeof peopleOpportunityBindingRequestSchema>;
export type PeopleOpportunityDisposition = z.infer<typeof peopleOpportunityDispositionSchema>;
export type PeopleOpportunityDispositionResult = z.infer<typeof peopleOpportunityDispositionResultSchema>;
export const bindDeferredDisposeSchema = deferredPersonMemoryClerkDispositionInputSchema.omit({
  writeOpportunityRef: true,
});
export const bindDeferredDisposeResultSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('bound'), lineage: writeOpportunityLineageV1Schema.optional() }).strict(),
  z.object({ status: z.literal('conflict') }).strict(),
]);
export const applyDeferredDisposeSchema = bindDeferredDisposeSchema.extend({ proofRef: proofRef.optional() });
export const applyDeferredDisposeResultSchema = z
  .object({
    status: z.enum(['awaiting_confirmation', 'not_actionable', 'not_available', 'conflict']),
  })
  .strict();

export interface MemoryPeopleOpportunityPort {
  bindDeferredDispose?(
    input: z.infer<typeof bindDeferredDisposeSchema>,
  ): Promise<z.infer<typeof bindDeferredDisposeResultSchema>>;
  applyDeferredDispose?(
    input: z.infer<typeof applyDeferredDisposeSchema>,
  ): Promise<z.infer<typeof applyDeferredDisposeResultSchema>>;
  /** Verifies canonical delivered evidence or lack of it for one exact callback operation and invocation. */
  bindOpportunity(input: PeopleOpportunityBindingRequest): Promise<PeopleOpportunityBinding>;
  /** Bind the admitted proof to an exact persisted staged effect and native terminal journal. */
  recordOpportunityDisposition(input: PeopleOpportunityDisposition): Promise<PeopleOpportunityDispositionResult>;
  invalidateOpportunity(input: z.infer<typeof peopleOpportunityInvalidationSchema>): Promise<boolean>;
}
