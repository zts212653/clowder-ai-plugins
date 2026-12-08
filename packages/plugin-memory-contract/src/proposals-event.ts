import { z } from 'zod';
import { COGNITIVE_TRANSITIONS, EVENT_CONFIDENCES } from './event.js';
import { memoryReadUsageSchema } from './memory-read-usage.js';

const id = z.string().trim().min(1).max(200);
const revision = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const timestamp = z.number().int().nonnegative();
const patch = z.object({
  summary: z.string().trim().min(1).max(1_000_000).optional(),
  cognitiveTransition: z.enum(COGNITIVE_TRANSITIONS).nullable().optional(),
  relatedHarness: z.string().trim().min(1).max(500).array().max(24).nullable().optional(),
  confidence: z.enum(EVENT_CONFIDENCES).optional(),
}).strict().refine((value) => Object.keys(value).length > 0);

const proposalId = { proposalId: id };
const eventStatus = z.enum(['active', 'retired']);
const rejectionReason = z.string().trim().min(1).max(500);
const proposalStatus = z.enum(['pending', 'approving', 'approved', 'rejected']);
const correctedRevision = { appliedRevision: revision.optional() };

export const eventCorrectionProposalViewSchema = z.object({
  ...proposalId,
  status: proposalStatus,
  expectedRevision: revision,
  reason: z.enum(['unsupported_by_source', 'outdated', 'not_applicable_here']),
  suggestedPatch: patch,
  sourceCatId: id,
  sourceThreadId: id,
  source: z.object({ threadId: id, messageId: id }).strict(),
  createdAt: timestamp,
  rejectionReason: rejectionReason.optional(),
  ...correctedRevision,
}).strict();

export const eventCorrectionRecordSchema = eventCorrectionProposalViewSchema.extend({
  eventId: id,
  ownerUserId: id,
  approvedBy: id.optional(),
  publicationState: z.enum(['staged', 'anchored', 'tombstoned', 'legacy_unanchored']).optional(),
});
export type EventCorrectionRecord = z.infer<typeof eventCorrectionRecordSchema>;

export const eventCorrectionDecisionInputSchema = z.discriminatedUnion('action', [
  z.object({ ...proposalId, action: z.literal('approve') }).strict(),
  z.object({ ...proposalId, action: z.literal('reject'), rejectionReason: rejectionReason.optional() }).strict(),
]);
export const eventCorrectionDispatchSchema = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('event.correction.get'), input: z.object(proposalId).strict() }).strict(),
  z.object({ operation: z.literal('event.correction.decide'), input: eventCorrectionDecisionInputSchema }).strict(),
  z.object({
    operation: z.literal('event.read_usage'),
    input: z.object({ eventId: id, revision }).strict(),
  }).strict(),
]);

const failure = z.object({
  status: z.union([z.literal(400), z.literal(401), z.literal(403), z.literal(404), z.literal(409), z.literal(503)]),
  error: z.string(),
  code: z.literal('APPROVAL_PUBLICATION_NOT_ANCHORED').optional(),
  proposalStatus: z.literal('rejected').optional(),
}).strict();

export const eventCorrectionGetResultSchema = z.union([
  z.object({ proposal: eventCorrectionProposalViewSchema }).strict(),
  failure,
]);
export const eventCorrectionDecideResultSchema = z.union([
  z.object({
    ...proposalId, status: z.literal('approved'), ...correctedRevision,
    replayed: z.boolean().optional(), recovered: z.literal(true).optional(),
  }).strict(),
  z.object({ ...proposalId, status: z.literal('rejected') }).strict(),
  failure,
]);
export const eventReadUsageResultSchema = z.union([memoryReadUsageSchema, failure]);

export const eventCorrectionReadSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('owned'), proposal: eventCorrectionRecordSchema }).strict(),
  z.object({ status: z.literal('missing') }).strict(),
  z.object({ status: z.literal('foreign') }).strict(),
]);
export const eventCorrectionTransitionSchema = z.discriminatedUnion('action', [
  z.object({ ...proposalId, action: z.literal('claim') }).strict(),
  z.object({ ...proposalId, action: z.literal('rollback') }).strict(),
  z.object({ ...proposalId, action: z.literal('finalize'), appliedRevision: revision }).strict(),
  z.object({ ...proposalId, action: z.literal('reject'), rejectionReason }).strict(),
]);
export const eventCorrectionActionJournalSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('pending') }).strict(),
  z.object({ status: z.literal('applied'), revision }).strict(),
  z.object({ status: z.literal('idempotency_conflict') }).strict(),
]);
export const eventCorrectionActionFinishSchema = z.discriminatedUnion('status', [
  z.object({ ...proposalId, status: z.literal('clear') }).strict(),
  z.object({ ...proposalId, status: z.literal('applied'), revision, eventStatus }).strict(),
]);

export interface MemoryEventCorrectionProposalPort {
  /** The active browser request authorizes precisely this proposal and decision. */
  admitEventCorrectionDecision(input: { proposalId: string; action: 'approve' | 'reject' }): Promise<{ decidedAt: number } | null>;
  readEventCorrection(input: { proposalId: string }): Promise<z.infer<typeof eventCorrectionReadSchema>>;
  /** Enforces exact publication, owner, and legacy transition fences and emits finalized updates. */
  transitionEventCorrection(input: z.infer<typeof eventCorrectionTransitionSchema>): Promise<EventCorrectionRecord | null>;
  correctionSourceAvailable(input: { proposalId: string; eventId: string; threadId: string; messageId: string }): Promise<boolean>;
  /** Uses the deployed owner action journal and request digest derived from the live, claimed proposal. */
  beginEventCorrectionAction(input: { proposalId: string }): Promise<z.infer<typeof eventCorrectionActionJournalSchema>>;
  finishEventCorrectionAction(input: z.infer<typeof eventCorrectionActionFinishSchema>): Promise<boolean>;
}
