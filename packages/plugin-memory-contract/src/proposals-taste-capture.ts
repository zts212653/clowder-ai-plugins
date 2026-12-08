import { z } from 'zod';
import { tasteProposalRecordSchema } from './proposals-taste.js';
import {
  TASTE_DIMENSIONS,
  tasteMemoryCorrectionProposalInputSchema,
  tasteMemoryCorrectionTargetSchema,
} from './taste.js';

const clientRequestId = z.string().min(1).max(200);
const proposalId = z.string().min(1).max(200);
const sourceMessageId = z.string().min(1);
const privacy = z.enum(['public', 'sensitive']);
const dimension = z.enum(TASTE_DIMENSIONS);
const takeaway = z.string().trim().min(1).max(500);
const captureText = z.string().min(1).max(2000).refine((value) => value.trim().length > 0);
const normalCapture = z.object({
  scene: captureText,
  quote: captureText,
  takeaway: takeaway.optional(),
  tags: z.string().trim().min(1).max(50).refine((value) => !/[\r\n]/.test(value)).array().min(1).max(10),
  dimension,
  privacy,
  sourceMessageId: sourceMessageId.optional(),
  clientRequestId,
}).strict();

export const tasteProposalCaptureInputSchema = z.union([normalCapture, tasteMemoryCorrectionProposalInputSchema]);
export type TasteProposalCaptureInput = z.infer<typeof tasteProposalCaptureInputSchema>;
export const tasteProposalCaptureDispatchSchema = z.object({
  operation: z.literal('taste.propose'),
  input: tasteProposalCaptureInputSchema,
}).strict();

export const tasteCaptureAdmissionSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ready'), originMessageId: sourceMessageId }).strict(),
  z.object({ status: z.literal('stale_ignored') }).strict(),
  z.object({ status: z.literal('missing_origin') }).strict(),
  z.object({ status: z.literal('origin_not_eligible') }).strict(),
]);
export const tasteCaptureReservationSchema = z.object({ proposalId, reserved: z.boolean() }).strict();
export const tasteCaptureRequestSchema = z.object({ clientRequestId }).strict();
export const tasteCaptureReferenceSchema = tasteCaptureRequestSchema.extend({ proposalId });
export const tasteCaptureRecordSchema = tasteProposalRecordSchema.extend({ sourceMessageId: sourceMessageId.optional() });
export type TasteCaptureRecord = z.infer<typeof tasteCaptureRecordSchema>;

export const tasteCaptureCreateSchema = z.union([
  tasteCaptureReferenceSchema.extend({ ...normalCapture.omit({ clientRequestId: true }).shape, sourceMessageId }),
  tasteCaptureReferenceSchema.extend({
    scene: z.string().min(1).max(8_000),
    quote: z.string().max(2_000),
    resolvedQuotes: z.string().min(1).max(2_000).array().max(16),
    takeaway: takeaway.optional(),
    tags: z.string().min(1).max(160).array().min(1).max(24),
    dimension,
    privacy,
    sourceMessageId,
    correctionTarget: tasteMemoryCorrectionTargetSchema,
  }),
]);
export type TasteCaptureCreate = z.infer<typeof tasteCaptureCreateSchema>;

export const tasteProposalCaptureResultSchema = z.union([
  z.object({
    proposalId,
    status: tasteProposalRecordSchema.shape.status,
    recovered: z.literal(true).optional(),
    deduped: z.literal(true).optional(),
  }).strict(),
  z.object({ status: z.literal('stale_ignored') }).strict(),
  z.object({
    statusCode: z.union([z.literal(400), z.literal(403), z.literal(409), z.literal(503)]),
    error: z.string(),
    code: z.enum(['stale_revision', 'not_available']).optional(),
    status: z.enum(['retryable', 'origin_thread_required']).optional(),
    sourceThreadId: z.string().optional(),
    retryAfter: z.literal(1).optional(),
  }).strict(),
]);
export type TasteProposalCaptureResult = z.infer<typeof tasteProposalCaptureResultSchema>;

type CaptureReference = z.infer<typeof tasteCaptureReferenceSchema>;

export interface MemoryTasteProposalCapturePort {
  /** Binds the validated request to the exact current callback, watcher admission, and canonical source. */
  admitTasteCapture(input: TasteProposalCaptureInput): Promise<z.infer<typeof tasteCaptureAdmissionSchema>>;
  lookupTasteCapture(input: z.infer<typeof tasteCaptureRequestSchema>): Promise<string | null>;
  reserveTasteCapture(input: z.infer<typeof tasteCaptureRequestSchema>): Promise<z.infer<typeof tasteCaptureReservationSchema>>;
  readTasteCapture(input: CaptureReference): Promise<TasteCaptureRecord | null>;
  createTasteCapture(input: TasteCaptureCreate): Promise<TasteCaptureRecord>;
  releaseTasteCapture(input: CaptureReference): Promise<void>;
  isTasteCaptureOriginCurrent(input: CaptureReference): Promise<boolean>;
  /** Rechecks canonical stored publication/source and uses the existing ApprovalIngress. */
  publishTasteCapture(input: CaptureReference): Promise<void>;
}
