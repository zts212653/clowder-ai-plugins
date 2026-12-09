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

export const eventCorrectionCaptureInputSchema = z.object({
  eventId: id,
  expectedRevision: revision,
  reason: eventCorrectionProposalViewSchema.shape.reason,
  suggestedPatch: patch,
  clientRequestId: z.string().trim().min(32).max(200).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/),
}).strict();
export type EventCorrectionCaptureInput = z.infer<typeof eventCorrectionCaptureInputSchema>;

export const eventCorrectionCaptureDispatchSchema = z.object({
  operation: z.literal('event.correction.propose'),
  input: eventCorrectionCaptureInputSchema,
}).strict();
export const eventCorrectionCaptureReferenceSchema = z.object(proposalId).strict();
export const eventCorrectionCaptureSourceSchema = z.object({
  threadId: z.string().min(1),
  messageId: z.string().min(1),
}).strict();
export const eventCorrectionCaptureReservationSchema = eventCorrectionCaptureReferenceSchema.extend({
  reserved: z.boolean(),
});
export const eventCorrectionCaptureResultSchema = z.union([
  z.object({ ...proposalId, status: proposalStatus, recovered: z.literal(true).optional(), deduped: z.literal(true).optional() })
    .strict(),
  z.object({ status: z.literal('stale_ignored') }).strict(),
  z.object({
    statusCode: z.union([z.literal(403), z.literal(404), z.literal(409), z.literal(503)]),
    error: z.string(),
    code: z.enum(['stale_revision', 'source_unavailable']).optional(),
    status: z.enum(['retryable', 'origin_thread_required']).optional(),
    sourceThreadId: z.string().optional(),
    retryAfter: z.literal(1).optional(),
  }).strict(),
]);
export type EventCorrectionCaptureResult = z.infer<typeof eventCorrectionCaptureResultSchema>;

type EventCorrectionCaptureReference = z.infer<typeof eventCorrectionCaptureReferenceSchema>;

/** Each call is bound to one authenticated callback, validated request, and persisted origin. */
export interface MemoryEventCorrectionCapturePort {
  lookupEventCorrectionCapture(): Promise<string | null>;
  readEventCorrectionCapture(input: EventCorrectionCaptureReference): Promise<z.infer<typeof eventCorrectionReadSchema>>;
  isEventCorrectionCaptureLatest(): Promise<boolean>;
  checkEventCorrectionCaptureSource(input: z.infer<typeof eventCorrectionCaptureSourceSchema>): Promise<boolean>;
  reserveEventCorrectionCapture(): Promise<z.infer<typeof eventCorrectionCaptureReservationSchema>>;
  /** Stages the validated request with native event evidence and authenticated origin. */
  createEventCorrectionCapture(input: EventCorrectionCaptureReference): Promise<EventCorrectionRecord>;
  releaseEventCorrectionCapture(input: EventCorrectionCaptureReference): Promise<void>;
  isEventCorrectionCaptureOriginCurrent(input: EventCorrectionCaptureReference): Promise<boolean>;
  /** Publishes the canonical card through ApprovalIngress; only Owner can apply it. */
  publishEventCorrectionCapture(input: EventCorrectionCaptureReference): Promise<void>;
}
