import { z } from 'zod';
import { entityProposalRecordSchema } from './proposals-entity.js';
import { eventCorrectionRecordSchema } from './proposals-event.js';
import { profileProposalRecordSchema } from './proposals-profile.js';
import { tasteDecisionFieldsSchema, tasteProposalRecordSchema } from './proposals-taste.js';

const nonblank = z.string().refine((value) => value.trim().length > 0);
const proposalId = z.string().min(1).max(512);
const time = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const featureId = z.enum(['F221', 'F231', 'F260', 'F276', 'F321']);
const coordinate = z.object({ threadId: nonblank, messageId: nonblank }).strict();
const origin = z.discriminatedUnion('kind', [
  coordinate.extend({ kind: z.literal('message') }),
  z.object({ kind: z.literal('event'), anchor: nonblank, summary: nonblank, threadId: nonblank.optional() }).strict(),
]);
export const memoryApprovalPublicationSchema = z.discriminatedUnion('state', [
  z
    .object({
      state: z.literal('anchored'),
      envelope: z
        .object({
          canonicalProposalId: nonblank,
          sourceFeatureId: featureId,
          ownerUserId: nonblank,
          requesterCatId: nonblank,
          originRef: origin,
          approvalCardRef: coordinate,
          createdAt: z.number().finite(),
        })
        .strict(),
    })
    .strict(),
  z.object({ state: z.literal('staged'), stagedAt: z.number().finite() }).strict(),
  z.object({ state: z.literal('tombstoned'), failedAt: z.number().finite(), reason: nonblank }).strict(),
  z
    .object({
      state: z.literal('legacy_unanchored'),
      legacyThreadId: nonblank.optional(),
      legacyMessageId: nonblank.optional(),
      classifiedAt: z.number().finite(),
    })
    .strict(),
]);
export type MemoryApprovalPublication = z.infer<typeof memoryApprovalPublicationSchema>;

const decisionFacts = {
  approvedAt: z.number().finite().optional(),
  approvedBy: z.string().optional(),
  rejectedAt: z.number().finite().optional(),
  rejectedBy: z.string().optional(),
  rejectionReason: z.string().optional(),
};
const publication = { publication: memoryApprovalPublicationSchema.optional() };
const tasteRow = tasteProposalRecordSchema
  .omit({
    publicationState: true,
    decisionDigest: true,
    legacyPublicationRecovery: true,
  })
  .extend({ ...decisionFacts, ...publication, sourceMessageId: z.string().optional() })
  .strip();
const profileRow = profileProposalRecordSchema
  .omit({
    beforeContent: true,
    afterContent: true,
    baseContentHash: true,
    signalProvenance: true,
    publicationState: true,
  })
  .extend({
    ...decisionFacts,
    ...publication,
    createdAt: time,
    cardMessageId: z.string().optional(),
    signalProvenance: z.object({ kind: profileProposalRecordSchema.shape.signalProvenance.shape.kind }),
  })
  .strip();
const entityRow = entityProposalRecordSchema
  .omit({ publicationState: true, approvalAttempt: true })
  .extend({
    ...decisionFacts,
    ...publication,
    createdAt: time,
    sourceCatId: z.string(),
  })
  .strip();
const eventRow = eventCorrectionRecordSchema
  .omit({ publicationState: true })
  .extend({
    ...decisionFacts,
    ...publication,
  })
  .strip();

export const memoryApprovalRecordSchema = z.discriminatedUnion('featureId', [
  z
    .object({ featureId: z.literal('F221'), proposal: tasteRow, snapshotFields: tasteDecisionFieldsSchema.optional() })
    .strict(),
  z.object({ featureId: z.literal('F231'), proposal: profileRow }).strict(),
  z.object({ featureId: z.literal('F260'), proposal: entityRow }).strict(),
  z
    .object({
      featureId: z.literal('F276'),
      proposal: z.string().min(1),
      decisionTime: time.optional(),
      personDisplayName: z.string().optional(),
    })
    .strict(),
  z.object({ featureId: z.literal('F321'), proposal: eventRow }).strict(),
]);
export type MemoryApprovalRecord = z.input<typeof memoryApprovalRecordSchema>;
export type ProjectableMemoryApproval = z.infer<typeof memoryApprovalRecordSchema>;
const frontier = z.object({ decidedAt: time, proposalId: z.string().max(512).nullable() }).strict();
export const memoryApprovalReadInputSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('pending'), featureId }).strict(),
  z.object({ kind: z.literal('settled'), featureId, limit: time.min(1).optional() }).strict(),
  z
    .object({ kind: z.literal('settled_page'), featureId, limit: time.min(1).max(61), before: frontier.optional() })
    .strict(),
  z.object({ kind: z.literal('decision'), featureId, proposalId }).strict(),
]);
export type MemoryApprovalReadInput = z.infer<typeof memoryApprovalReadInputSchema>;
export const memoryApprovalDispatchSchema = z
  .object({
    operation: z.literal('approvals.read'),
    input: memoryApprovalReadInputSchema,
  })
  .strict();
export const memoryApprovalSourceFailureSchema = z
  .object({
    status: z.literal(503),
    code: z.enum(['APPROVAL_HISTORY_UNAVAILABLE', 'APPROVAL_HISTORY_PREPARING']),
    error: z.string(),
  })
  .strict();
export type MemoryApprovalSourceFailure = z.infer<typeof memoryApprovalSourceFailureSchema>;
export const memoryApprovalRecordPageSchema = z
  .object({
    records: memoryApprovalRecordSchema.array(),
    frontier: frontier.nullable(),
    hasMore: z.boolean(),
  })
  .strict();
export type MemoryApprovalRecordPage = z.input<typeof memoryApprovalRecordPageSchema>;
export interface MemoryApprovalSourcePort {
  /** Reads one activated caller's canonical feature index, never Guest-supplied owner IDs or storage keys. */
  readApprovalRecords(input: MemoryApprovalReadInput): Promise<MemoryApprovalRecordPage | MemoryApprovalSourceFailure>;
}

const navigation = z.discriminatedUnion('state', [
  z.object({ state: z.literal('anchored'), originRef: origin, approvalCardRef: coordinate }).strict(),
  z
    .object({
      state: z.literal('legacy_unanchored'),
      legacyThreadId: z.string().optional(),
      legacyMessageId: z.string().optional(),
    })
    .strict(),
]);
export type MemoryApprovalNavigation = z.infer<typeof navigation>;
const base = {
  proposalId,
  sourceFeatureId: featureId,
  requesterCatId: nonblank,
  ownerUserId: nonblank,
  summary: z.string(),
  detail: z.record(z.unknown()),
  navigation,
  createdAt: time,
  decisionMode: z.enum(['approve-reject', 'resume-only', 'claim-select']).optional(),
};
export const memoryPendingApprovalItemSchema = z
  .object({
    ...base,
    status: z.enum(['pending', 'approving']),
    inlineApprovable: z.boolean(),
    expiresAt: time.optional(),
  })
  .strict();
export type MemoryPendingApprovalItem = z.infer<typeof memoryPendingApprovalItemSchema>;
export const memorySettledApprovalItemSchema = z
  .object({
    ...base,
    status: z.enum(['approved', 'rejected', 'withdrawn', 'superseded']),
    decidedAt: time,
    decidedBy: z.string(),
  })
  .strict();
export type MemorySettledApprovalItem = z.infer<typeof memorySettledApprovalItemSchema>;
export const memoryApprovalDecisionSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('pending') }).strict(),
  z.object({ state: z.literal('closed') }).strict(),
  z.object({ state: z.literal('decided'), item: memorySettledApprovalItemSchema }).strict(),
]);
export type MemoryApprovalDecision = z.infer<typeof memoryApprovalDecisionSchema>;
export const memoryApprovalPendingResultSchema = z.union([
  z.object({ records: memoryPendingApprovalItemSchema.array() }).strict(),
  memoryApprovalSourceFailureSchema,
]);
export const memoryApprovalSettledResultSchema = z.union([
  z.object({ records: memorySettledApprovalItemSchema.array() }).strict(),
  memoryApprovalSourceFailureSchema,
]);
export const memoryApprovalSettledPageResultSchema = z.union([
  z
    .object({ records: memorySettledApprovalItemSchema.array(), frontier: frontier.nullable(), hasMore: z.boolean() })
    .strict(),
  memoryApprovalSourceFailureSchema,
]);
export const memoryApprovalDecisionResultSchema = z.union([
  memoryApprovalDecisionSchema,
  memoryApprovalSourceFailureSchema,
]);
