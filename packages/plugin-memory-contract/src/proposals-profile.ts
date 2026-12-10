import { z } from 'zod';

const proposalId = z.string().min(1).max(200);
const proposalRef = z.object({ proposalId }).strict();
const layer = z.enum(['primer', 'corpus', 'capsule']);
const state = z.enum(['pending', 'approving', 'approved', 'rejected']);
const rejectionReason = z.string().trim().min(1).max(500);
const revision = z.string().regex(/^sha256:[a-f0-9]{64}$/);

export const profileProposalRecordSchema = proposalRef.extend({
  createdBy: z.string().min(1),
  status: state,
  sourceCatId: z.string().min(1),
  sourceThreadId: z.string().min(1),
  targetLayer: layer,
  targetPath: z.string().min(1),
  beforeContent: z.string(),
  // Predates optimistic revision pinning on the oldest stored proposals.
  baseContentHash: z.string().regex(/^(?:[a-f0-9]{64})?$/),
  afterContent: z.string(),
  rationale: z.string(),
  signalProvenance: z.object({
    kind: z.enum(['cvo-instructed', 'cat-declared', 'magic-word', 'message-coordinate', 'sign-off', 'reaction']),
    sourceThreadId: z.string(),
    sourceMessageId: z.string().optional(),
  }).strict(),
  publicationState: z.enum(['staged', 'tombstoned', 'anchored', 'legacy_unanchored']).optional(),
  writtenPath: z.string().min(1).optional(),
  provenancePath: z.string().min(1).optional(),
});
export type ProfileProposalRecord = z.infer<typeof profileProposalRecordSchema>;
export const profileProposalReadSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('missing') }).strict(),
  z.object({ status: z.literal('foreign') }).strict(),
  z.object({ status: z.literal('owned'), proposal: profileProposalRecordSchema }).strict(),
]);
export const profileProposalDecisionInputSchema = z.discriminatedUnion('action', [
  proposalRef.extend({ action: z.literal('approve') }),
  proposalRef.extend({ action: z.literal('reject'), rejectionReason: rejectionReason.optional() }),
]);
export const profileProposalDispatchSchema = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('profile.proposal.get'), input: proposalRef }).strict(),
  z.object({ operation: z.literal('profile.proposal.decide'), input: profileProposalDecisionInputSchema }).strict(),
]);
export const profileProposalsByTargetDispatchSchema = z.object({
  operation: z.literal('profile.proposals.by_target'),
  input: z.object({ targetPath: z.string().min(1).max(500) }).strict(),
}).strict();
export const profileProposalsByTargetResultSchema = z.array(z.object({
  proposalId,
  status: state,
  expectedRevision: z.string().regex(/^sha256:(?:[a-f0-9]{64})?$/),
  suggestedContent: z.string(),
  rationale: z.string(),
  sourceCatId: z.string().min(1),
  sourceThreadId: z.string().min(1),
  createdAt: z.number().int().nonnegative(),
  decisionEndpointBase: z.literal('/api/profile-updates'),
  approvalState: profileProposalRecordSchema.shape.publicationState.unwrap(),
  approvalCardRef: z.object({ threadId: z.string().min(1), messageId: z.string().min(1) }).strict().optional(),
  rejectionReason: z.string().optional(),
}).strict());
export const profileProposalDecisionAdmissionSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ready'),
    relationshipKey: z.string().min(1).optional(),
    writtenPath: z.string().min(1).optional(),
    provenancePath: z.string().min(1).optional(),
  }).strict(),
  z.object({ status: z.literal('invalid_target'), error: z.string() }).strict(),
  z.object({ status: z.literal('unavailable') }).strict(),
]);
export const profileProposalJournalSchema = z.discriminatedUnion('action', [
  proposalRef.extend({ action: z.literal('claim') }),
  proposalRef.extend({ action: z.literal('rollback') }),
  proposalRef.extend({ action: z.literal('checkpoint'), step: z.enum(['content', 'provenance']) }),
  proposalRef.extend({ action: z.literal('finalize') }),
  proposalRef.extend({ action: z.literal('reject'), rejectionReason: rejectionReason.optional() }),
]);
export type ProfileProposalJournalRequest = z.infer<typeof profileProposalJournalSchema>;

const cacheInvalidation = z.object({
  ownerUserId: z.string().min(1),
  sourceCatId: z.string().min(1).optional(),
}).strict();
const failure = z.object({
  statusCode: z.union([z.literal(403), z.literal(404), z.literal(409), z.literal(500), z.literal(503)]),
  error: z.string(),
  status: z.union([state, z.literal('stale')]).optional(),
  code: z.literal('APPROVAL_PUBLICATION_NOT_ANCHORED').optional(),
  recovery: z.literal('retry_same_approval').optional(),
  cacheInvalidation: cacheInvalidation.optional(),
}).strict();

export const profileProposalGetResultSchema = z.union([proposalRef.extend({ status: state }), failure]);
export const profileProposalDecideResultSchema = z.union([
  proposalRef.extend({
    status: z.literal('approved'),
    recovered: z.boolean(),
    revision,
    targetLayer: layer,
    writtenPath: z.string().optional(),
    cacheInvalidation: cacheInvalidation.optional(),
    indexRefreshStatus: z.enum(['refreshed', 'skipped', 'error']).optional(),
  }),
  proposalRef.extend({ status: z.literal('rejected'), deduped: z.literal(true).optional() }),
  failure,
]);

export interface MemoryProfileProposalPort {
  readProfileProposal(input: z.infer<typeof proposalRef>): Promise<z.infer<typeof profileProposalReadSchema>>;
  admitProfileProposalDecision(input: { proposalId: string; action: 'approve' | 'reject' }):
    Promise<z.infer<typeof profileProposalDecisionAdmissionSchema>>;
  changeProfileProposal(input: ProfileProposalJournalRequest): Promise<ProfileProposalRecord | null>;
}
