import { z } from 'zod';
import { ENTITY_CONFLICT_RESOLUTION_ACTIONS, ENTITY_STANCES, entityProvenanceSchema } from './entity.js';

const id = z.string().min(1).max(500);
const proposalId = z.string().min(1).max(200);
const decidedAt = z.number().int().nonnegative().finite();
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/);
const status = z.enum(['pending', 'approved', 'rejected']);
const entityType = z.enum(['person', 'cat', 'feature', 'concept', 'external']);
export const entityProposalRecordSchema = z.object({
  proposalId, status, entityId: id, entityType, canonicalName: id, aliases: z.string().array(),
  stance: z.enum(ENTITY_STANCES), visibilityScope: z.string(), provenance: entityProvenanceSchema.array(),
  rationale: z.string(), ownerUserId: id, sourceThreadId: id,
  publicationState: z.enum(['staged', 'anchored', 'tombstoned', 'legacy_unanchored']).optional(),
  approvalAttempt: z.object({ decidedAt, fingerprint }).strict().optional(),
}).strict();
export type EntityProposalRecord = z.infer<typeof entityProposalRecordSchema>;

const targetEntity = z.object({
  entityId: id, entityType, canonicalName: z.string(), aliases: z.string().array(),
  stance: z.string(), visibilityScope: z.string(), status: z.string(), updatedAt: z.string().optional(),
}).strict();
const resolutionAction = z.enum(ENTITY_CONFLICT_RESOLUTION_ACTIONS);
const reason = z.enum(['existing-entity-change', 'surface-collision']);
const context = z.object({
  version: z.literal(1), reason, fingerprint, incoming: targetEntity, candidates: targetEntity.array(),
  conflictingSurfaces: z.string().array(), canonicalReplacementRequiredFor: z.string().array(),
  allowedActions: z.union([resolutionAction, z.literal('reject')]).array(),
}).strict().nullable();
const coordinates = { proposalId, decidedAt };
export const entityProposalDecisionInputSchema = z.discriminatedUnion('action', [
  z.object({ ...coordinates, action: z.literal('approve') }).strict(),
  z.object({ ...coordinates, action: z.literal('reject'), rejectionReason: z.string().trim().min(1).max(500).optional() }).strict(),
  z.object({
    ...coordinates, action: z.literal('resolve'),
    resolution: z.object({
      action: resolutionAction, fingerprint, replacementCanonicalNames: z.record(z.string().trim().min(1).max(200)).optional(),
    }).strict(),
  }).strict(),
]);
export const entityProposalDecisionDispatchSchema = z.object({
  operation: z.literal('entity.proposal.decide'), input: entityProposalDecisionInputSchema,
}).strict();
export const entityProposalDecisionResultSchema = z.union([
  z.object({ proposalId, status: z.literal('approved'), entityId: id }).strict(),
  z.object({ proposalId, status: z.literal('rejected'), deduped: z.literal(true).optional() }).strict(),
  z.object({
    status: z.union([z.literal(403), z.literal(404), z.literal(409), z.literal(422), z.literal(500)]), error: z.string(),
    code: z.string().optional(), proposalStatus: status.optional(),
    message: z.string().optional(), incomingEntityId: id.optional(), conflictingEntityIds: id.array().optional(),
    conflictingSurfaces: z.string().array().optional(), reason: reason.optional(), conflict: context.optional(),
  }).strict(),
]);
export const entityProposalReadRequestSchema = z.object({ proposalId }).strict();
export const entityProposalReadResultSchema = z.union([
  z.object({ status: z.enum(['missing', 'foreign']) }).strict(),
  z.object({ status: z.literal('owned'), proposal: entityProposalRecordSchema }).strict(),
]);
export const entityProposalJournalSchema = z.discriminatedUnion('action', [
  z.object({ ...coordinates, action: z.literal('claim'), decisionFingerprint: fingerprint }).strict(),
  z.object({ ...coordinates, action: z.literal('rollback'), decisionFingerprint: fingerprint }).strict(),
  z.object({ ...coordinates, action: z.literal('announce'), decisionFingerprint: fingerprint,
    effectProof: z.string().regex(/^entity-revision:[1-9]\d*$/) }).strict(),
  z.object({ ...coordinates, action: z.literal('reject'), rejectionReason: z.string().trim().min(1).max(500).optional() }).strict(),
]);
export type EntityProposalJournalRequest = z.infer<typeof entityProposalJournalSchema>;

export interface MemoryEntityProposalPort {
  readEntityProposal(input: z.infer<typeof entityProposalReadRequestSchema>): Promise<z.infer<typeof entityProposalReadResultSchema>>;
  changeEntityProposal(input: EntityProposalJournalRequest): Promise<EntityProposalRecord | null>;
}

export const entityProposalCaptureInputSchema = z.object({
  entityId: z.string().min(1).max(200),
  entityType,
  canonicalName: z.string().min(1).max(200),
  aliases: z.array(z.string().min(1).max(200)).min(1).max(20),
  stance: z.enum(ENTITY_STANCES),
  visibilityScope: z.literal('workspace'),
  provenance: z.array(entityProvenanceSchema).min(1).max(10),
  rationale: z.string().min(1).max(1000),
  clientRequestId: z.string().min(1).max(200),
});
export type EntityProposalCaptureInput = z.infer<typeof entityProposalCaptureInputSchema>;

export const entityProposalCaptureDispatchSchema = z.object({
  operation: z.literal('entity.propose'),
  input: entityProposalCaptureInputSchema,
}).strict();
export const entityProposalCaptureRecordSchema = entityProposalRecordSchema.extend({ sourceCatId: id });
export type EntityProposalCaptureRecord = z.infer<typeof entityProposalCaptureRecordSchema>;
export const entityProposalCaptureReadResultSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('owned'), proposal: entityProposalCaptureRecordSchema }).strict(),
  z.object({ status: z.literal('missing') }).strict(),
  z.object({ status: z.literal('foreign') }).strict(),
]);
export const entityProposalCaptureReservationSchema = entityProposalReadRequestSchema.extend({ reserved: z.boolean() });
export const entityProposalCaptureResultSchema = z.union([
  z.object({
    proposalId,
    status,
    entityId: id,
    recovered: z.literal(true).optional(),
    deduped: z.literal(true).optional(),
  }).strict(),
  z.object({
    statusCode: z.union([z.literal(403), z.literal(409), z.literal(503)]),
    error: z.string(),
    status: z.enum(['retryable', 'origin_thread_required']).optional(),
    sourceThreadId: z.string().optional(),
    retryAfter: z.literal(1).optional(),
  }).strict(),
]);
export type EntityProposalCaptureResult = z.infer<typeof entityProposalCaptureResultSchema>;

type EntityProposalCaptureReference = z.infer<typeof entityProposalReadRequestSchema>;

/** Scoped to one authenticated callback and its exact validated proposal. */
export interface MemoryEntityProposalCapturePort {
  lookupEntityCapture(): Promise<string | null>;
  reserveEntityCapture(): Promise<z.infer<typeof entityProposalCaptureReservationSchema>>;
  readEntityCapture(input: EntityProposalCaptureReference): Promise<z.infer<typeof entityProposalCaptureReadResultSchema>>;
  createEntityCapture(input: EntityProposalCaptureReference): Promise<EntityProposalCaptureRecord>;
  releaseEntityCapture(input: EntityProposalCaptureReference): Promise<void>;
  isEntityCaptureOriginCurrent(input: EntityProposalCaptureReference): Promise<boolean>;
  /** Publishes or reopens the original approval card using the saved origin. */
  publishEntityCapture(input: EntityProposalCaptureReference): Promise<void>;
}

export const entityProposalReadDispatchSchema = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('entity.proposals.by_target'), input: z.object({ entityId: id }).strict() }).strict(),
  z.object({
    operation: z.literal('entity.proposals.match'),
    input: z.object({ phrase: z.string().max(500), state: z.enum(['pending', 'rejected']) }).strict(),
  }).strict(),
]);
export type EntityProposalReadDispatch = z.infer<typeof entityProposalReadDispatchSchema>;
export const entityProposalMatchResultSchema = z.object({ proposalId: proposalId.nullable() }).strict();
export const entityProposalViewsSchema = z.array(z.object({
  proposalId,
  status,
  suggestedPatch: z.object({
    entityType, canonicalName: id, aliases: z.string().array(), stance: z.enum(ENTITY_STANCES), visibilityScope: z.string(),
  }).strict(),
  rationale: z.string(),
  sourceCatId: id,
  sourceThreadId: id,
  createdAt: decidedAt,
  decisionEndpointBase: z.literal('/api/entity-proposals'),
  approvalState: z.enum(['anchored', 'staged', 'tombstoned', 'legacy_unanchored']),
  approvalCardRef: z.object({ threadId: id, messageId: id }).strict().optional(),
  rejectionReason: z.string().optional(),
}).strict()).max(100);