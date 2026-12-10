import { z } from 'zod';
import { hardForgetActionSchema, memoryOwnerRevisionSchema, ownerActionBase } from './owner-actions.js';
import { profileUsageSummarySchema } from './profile-usage.js';
export type { ProfileUsageSummary } from './profile-usage.js';

export const profileMemoryOwnerActionSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('replace_content'),
      ...ownerActionBase,
      content: z.string().min(1).max(20_000),
    })
    .strict(),
  hardForgetActionSchema,
]);
export type ProfileMemoryOwnerAction = z.infer<typeof profileMemoryOwnerActionSchema>;

const profileEntrySchema = z.object({
  id: z.string().min(1).max(200),
  type: z.literal('profile'),
  layer: z.enum(['primer', 'corpus', 'capsule']),
  relationshipKey: z.string().nullable(),
  uri: z.string(),
  title: z.string(),
  status: z.literal('active'),
  revision: memoryOwnerRevisionSchema,
  content: z.string(),
  updatedAt: z.number().finite().optional(),
});
export type ProfileMemoryEntry = z.infer<typeof profileEntrySchema>;

const profileIdentity = z.object({ memoryId: z.string().min(1).max(200) }).strict();
const profileRevisionIdentity = profileIdentity.extend({ revision: memoryOwnerRevisionSchema });
const profileCommand = profileIdentity.extend({ command: profileMemoryOwnerActionSchema });

export const PROFILE_OWNER_ACTION_OPERATION = 'profile.owner_action' as const;
export const profileOwnerActionDispatchSchema = z.object({
  operation: z.literal(PROFILE_OWNER_ACTION_OPERATION),
  input: profileCommand,
}).strict();
export type ProfileOwnerActionDispatchInput = z.infer<typeof profileOwnerActionDispatchSchema>;

const profileOwnerActionReceipt = {
  ...profileIdentity.shape,
  outcome: z.enum(['applied', 'replayed']),
};
export const profileOwnerActionResultSchema = z.union([
  z.object({
    ...profileOwnerActionReceipt,
    action: z.literal('replace_content'),
    revision: memoryOwnerRevisionSchema,
    status: z.literal('active'),
  }).strict(),
  z.object({
    ...profileOwnerActionReceipt,
    action: z.literal('hard_forget'),
    forgetScope: z.object({
      canonicalMemory: z.literal('deleted'),
      derivedProjections: z.literal('invalidated'),
      originalSource: z.literal('preserved'),
      immutableAudit: z.literal('retained'),
    }).strict(),
  }).strict(),
  z.object({
    error: z.enum(['not_available', 'stale_revision', 'idempotency_conflict', 'invalid_content', 'mutation_unavailable']),
  }).strict(),
]);
export type ProfileOwnerActionResult = z.infer<typeof profileOwnerActionResultSchema>;

const readUsageRequestId = z.string().trim().min(1).max(200);
const profileReadUsageInput = z.discriminatedUnion('principalKind', [
  profileRevisionIdentity.extend({
    requestId: readUsageRequestId,
    principalKind: z.literal('invocation'),
    parentInvocationId: z.string().min(1).optional(),
  }),
  profileRevisionIdentity.extend({ requestId: readUsageRequestId, principalKind: z.literal('agent_key') }),
]);

const profileProvenanceCoordinate = z.object({
  label: z.string().optional(),
  threadId: z.string().optional(),
  messageId: z.string().optional(),
  occurredAt: z.number().finite().nullable(),
});
export type ProfileProvenanceCoordinate = z.infer<typeof profileProvenanceCoordinate>;

export const profileDispatchSchema = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('profile.list'), input: z.object({}).strict() }).strict(),
  z.object({ operation: z.literal('profile.get'), input: profileIdentity }).strict(),
  z.object({ operation: z.literal('profile.provenance'), input: profileRevisionIdentity }).strict(),
  z.object({ operation: z.literal('profile.usage'), input: profileRevisionIdentity }).strict(),
  z.object({ operation: z.literal('profile.read_usage'), input: profileReadUsageInput }).strict(),
  z.object({ operation: z.literal('profile.mutate'), input: profileCommand }).strict(),
  z.object({ operation: z.literal('profile.recover'), input: profileCommand }).strict(),
]);

export type ProfileDispatchInput = z.infer<typeof profileDispatchSchema>;
export type ProfileReadUsageRequest = Extract<ProfileDispatchInput, { operation: 'profile.read_usage' }>;
export const profileReadUsageResult = z.enum(['recorded', 'conflict']);
const profileReadFailure = z.object({ outcome: z.enum(['not_available', 'stale_revision']) });

export const profileOutputSchemas = {
  'profile.list': profileEntrySchema.array(),
  'profile.get': profileEntrySchema.nullable(),
  'profile.provenance': z.union([
    z.object({ outcome: z.literal('found'), coordinates: profileProvenanceCoordinate.array() }),
    profileReadFailure,
  ]),
  'profile.usage': z.union([
    z.object({ outcome: z.literal('found'), usage: profileUsageSummarySchema }),
    profileReadFailure,
  ]),
  'profile.read_usage': profileReadUsageResult,
  'profile.mutate': z.union([
    z.object({ outcome: z.literal('applied'), entry: profileEntrySchema }),
    z.object({ outcome: z.enum(['forgotten', 'not_available', 'stale_revision', 'idempotency_conflict', 'invalid_content']) }),
  ]),
  'profile.recover': z.discriminatedUnion('action', [
    z.object({ action: z.literal('replace_content'), revision: memoryOwnerRevisionSchema }),
    z.object({ action: z.literal('hard_forget') }),
  ]).nullable(),
} satisfies Record<ProfileDispatchInput['operation'], z.ZodType>;

export type ProfileMemoryMutation = z.infer<(typeof profileOutputSchemas)['profile.mutate']>;
export type ProfileMemoryRecovery = z.infer<(typeof profileOutputSchemas)['profile.recover']>;

/** Optional approval operations. Older providers keep serving all existing profile operations. */
export const CAPSULE_APPROVAL_OPERATION = 'profile.approveCapsule' as const;
export const CORPUS_APPROVAL_OPERATION = 'profile.approveCorpus' as const;
export const PRIMER_APPROVAL_OPERATION = 'profile.approvePrimer' as const;
const approvalFileId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
const profileApprovalInput = z.object({
    step: z.enum(['content', 'provenance']),
    proposalId: approvalFileId,
    sourceCatId: approvalFileId,
    sourceThreadId: z.string().min(1),
    rationale: z.string(),
    signalProvenance: z.object({
      kind: z.string().min(1),
      // Historical audit metadata may omit the signal thread. The action thread stays required.
      sourceThreadId: z.string(),
      sourceMessageId: z.string().optional(),
    }).strict(),
    expectedRevision: memoryOwnerRevisionSchema,
    beforeContent: z.string(),
    afterContent: z.string().min(1).max(20_000),
    recovering: z.boolean(),
}).strict();
export const capsuleApprovalSchema = z.object({
  operation: z.literal(CAPSULE_APPROVAL_OPERATION),
  input: profileApprovalInput,
}).strict();
export type CapsuleApprovalRequest = z.infer<typeof capsuleApprovalSchema>;
export const corpusApprovalSchema = z.object({
  operation: z.literal(CORPUS_APPROVAL_OPERATION),
  input: profileApprovalInput,
}).strict();
export type CorpusApprovalRequest = z.infer<typeof corpusApprovalSchema>;
export const primerApprovalSchema = z.object({
  operation: z.literal(PRIMER_APPROVAL_OPERATION),
  input: profileApprovalInput.extend({ relationshipKey: approvalFileId }),
}).strict();
export type PrimerApprovalRequest = z.infer<typeof primerApprovalSchema>;
export const profileApprovalSchema = z.discriminatedUnion('operation', [
  capsuleApprovalSchema,
  corpusApprovalSchema,
  primerApprovalSchema,
]);
export const profileApprovalResult = z.object({
  outcome: z.enum(['written', 'stale_revision', 'invalid_content', 'source_conflict']),
}).strict();
export type ProfileApprovalResult = z.infer<typeof profileApprovalResult>;
export const capsuleApprovalResult = profileApprovalResult;
export type CapsuleApprovalResult = ProfileApprovalResult;

export const CURRENT_RELATIONSHIP_PROFILE_URI = 'cat-cafe-profile://relationship/current' as const;
export const CURRENT_CORPUS_PROFILE_URI = 'cat-cafe-profile://corpus/current' as const;
