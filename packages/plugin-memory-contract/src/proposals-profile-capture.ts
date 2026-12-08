import { z } from 'zod';
import { profileProposalRecordSchema } from './proposals-profile.js';

const layer = profileProposalRecordSchema.shape.targetLayer;
const proposalStatus = profileProposalRecordSchema.shape.status;
const provenance = profileProposalRecordSchema.shape.signalProvenance;
const revision = z.string().regex(/^sha256:[a-f0-9]{64}$/);

export const profileProposalCaptureInputSchema = z.object({
  afterContent: z.string().min(1).max(20_000),
  rationale: z.string().trim().min(1).max(1_000),
  signalKind: provenance.shape.kind,
  sourceMessageId: z.string().min(1).optional(),
  targetLayer: layer.default('primer'),
  expectedRevision: revision.optional(),
  clientRequestId: z.string().min(1).max(200).optional(),
});
export type ProfileProposalCaptureInput = z.infer<typeof profileProposalCaptureInputSchema>;

export const profileProposalCaptureDispatchSchema = z.object({
  operation: z.literal('profile.propose'),
  input: profileProposalCaptureInputSchema,
}).strict();

export const profileProposalCaptureReferenceSchema = profileProposalRecordSchema.pick({ proposalId: true });
const reference = profileProposalCaptureReferenceSchema.shape;
export const profileProposalCaptureRecordSchema = profileProposalRecordSchema.pick({
  proposalId: true,
  status: true,
  createdBy: true,
  sourceCatId: true,
  sourceThreadId: true,
  targetLayer: true,
  afterContent: true,
  rationale: true,
}).extend({
  // The legacy Redis codec emits empty strings for missing hash and origin thread.
  baseContentHash: z.string(),
  signalProvenance: provenance.extend({ sourceThreadId: z.string() }),
});
export type ProfileProposalCaptureRecord = z.infer<typeof profileProposalCaptureRecordSchema>;
export const profileProposalCaptureReadResultSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('owned'), proposal: profileProposalCaptureRecordSchema }).strict(),
  z.object({ status: z.literal('missing') }).strict(),
  z.object({ status: z.literal('foreign') }).strict(),
]);
export const profileProposalCaptureAdmissionSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ready'), originMessageId: z.string().min(1) }).strict(),
  z.object({ status: z.literal('stale_ignored') }).strict(),
  z.object({ status: z.literal('missing_origin') }).strict(),
  z.object({ status: z.literal('origin_not_eligible') }).strict(),
]);
export const profileProposalCapturePrimerSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ready'), relationshipKey: z.string().min(1) }).strict(),
  z.object({ status: z.literal('invalid_persona'), error: z.string() }).strict(),
]);
export const profileProposalCaptureRecoverySchema = z.enum(['ready', 'origin_not_eligible', 'reservation_changed']);
export const profileProposalCaptureReservationSchema = profileProposalCaptureReferenceSchema.extend({
  reserved: z.boolean(),
});
export const profileProposalCaptureCreateSchema = profileProposalCaptureReferenceSchema.extend({
  beforeContent: z.string(),
});
export const profileProposalCaptureCreateResultSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('created'), ...reference, proposalStatus }).strict(),
  z.object({ status: z.literal('reservation_changed') }).strict(),
]);

const diff = z.object({
  beforeRevision: z.string(),
  afterRevision: revision,
  identical: z.boolean(),
  initialWrite: z.boolean(),
  addedLineCount: z.number().int().nonnegative(),
  removedLineCount: z.number().int().nonnegative(),
  hunkCount: z.number().int().nonnegative(),
  unifiedDiff: z.string(),
}).strict();
const visibleCard = { messageId: z.string().min(1), diff };
export const profileProposalCapturePublicationSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('visible'), ...visibleCard }).strict(),
  z.object({ status: z.literal('legacy_card_unavailable') }).strict(),
]);
export const profileProposalCaptureResultSchema = z.union([
  z.object({
    ...reference,
    status: proposalStatus,
    ...visibleCard,
    deduped: z.literal(true).optional(),
    routing_advisory: z.object({
      suggestedTool: z.literal('cat_cafe_remember'),
      suggestedTarget: z.literal('taste'),
      reason: z.string(),
    }).strict().optional(),
  }).strict(),
  z.object({ status: z.literal('stale_ignored') }).strict(),
  z.object({
    statusCode: z.union([z.literal(400), z.literal(403), z.literal(409), z.literal(503)]),
    proposalId: reference.proposalId.optional(),
    error: z.string(),
    detail: z.string().optional(),
    recovery: z.enum(['read_profile_then_revise', 'retry_same_request']).optional(),
    status: z.literal('retryable').optional(),
    retryable: z.literal(true).optional(),
    retryAfter: z.literal(1).optional(),
  }).strict(),
]);
export type ProfileProposalCaptureResult = z.infer<typeof profileProposalCaptureResultSchema>;

type ProfileProposalCaptureReference = z.infer<typeof profileProposalCaptureReferenceSchema>;

/** Uses the exact validated callback request and server-authenticated origin. */
export interface MemoryProfileProposalCapturePort {
  admitProfileCapture(): Promise<z.infer<typeof profileProposalCaptureAdmissionSchema>>;
  lookupProfileCapture(): Promise<string | null>;
  readProfileCapture(input: ProfileProposalCaptureReference): Promise<z.infer<typeof profileProposalCaptureReadResultSchema>>;
  confirmProfileCaptureRecovery(input: ProfileProposalCaptureReference): Promise<z.infer<typeof profileProposalCaptureRecoverySchema>>;
  resolveProfileCapturePrimer(): Promise<z.infer<typeof profileProposalCapturePrimerSchema>>;
  reserveProfileCapture(): Promise<z.infer<typeof profileProposalCaptureReservationSchema>>;
  createProfileCapture(input: z.infer<typeof profileProposalCaptureCreateSchema>): Promise<z.infer<typeof profileProposalCaptureCreateResultSchema>>;
  releaseProfileCapture(input: ProfileProposalCaptureReference): Promise<void>;
  /** Publishes the original card or recovers its historic message without staging another proposal. */
  publishProfileCapture(input: ProfileProposalCaptureReference): Promise<z.infer<typeof profileProposalCapturePublicationSchema>>;
}
