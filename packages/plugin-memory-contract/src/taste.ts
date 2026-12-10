import { z } from 'zod';
import { hardForgetActionSchema, memoryOwnerRequestIdSchema, memoryOwnerRevisionSchema, ownerActionBase, retireActionSchema } from './owner-actions.js';
export type { MemoryLifecycleStatus } from './owner-actions.js';

export const TASTE_DIMENSIONS = [
  'relationship-stance',
  'cognitive-honesty',
  'architecture-aesthetics',
  'visual-quality',
  'authentic-expression',
  'system-philosophy',
  'creative-craft',
] as const;

const tasteCorrectionPatchSchema = z
  .object({
    takeaway: z.string().trim().min(1).max(500).nullable().optional(),
    quotes: z.array(z.string().trim().min(1).max(2_000)).max(16).optional(),
    scene: z.string().trim().min(1).max(8_000).optional(),
    tags: z.array(z.string().trim().min(1).max(160)).min(1).max(24).optional(),
    dimension: z.enum(TASTE_DIMENSIONS).optional(),
  })
  .strict()
  .refine((patch) => Object.keys(patch).length > 0, { message: 'Taste correction patch must not be empty' });
export type TasteMemoryCorrectionPatch = z.infer<typeof tasteCorrectionPatchSchema>;

export const MEMORY_CORRECTION_REASONS = ['unsupported_by_source', 'outdated', 'not_applicable_here'] as const;
export const memoryCorrectionReasonSchema = z.enum(MEMORY_CORRECTION_REASONS);
export type MemoryCorrectionReason = z.infer<typeof memoryCorrectionReasonSchema>;

const tasteVignetteAnchorSchema = z
  .string()
  .regex(/^taste-vignette:(?:docs\/taste\/vignettes|private\/taste)\/[\p{L}\p{N}][\p{L}\p{N}._-]*\.md$/u);

export const tasteMemoryCorrectionTargetSchema = z
  .object({
    sourceAnchor: tasteVignetteAnchorSchema,
    expectedRevision: memoryOwnerRevisionSchema,
    reason: memoryCorrectionReasonSchema,
    suggestedPatch: tasteCorrectionPatchSchema,
  })
  .strict();
export type TasteMemoryCorrectionTarget = z.infer<typeof tasteMemoryCorrectionTargetSchema>;

export const tasteMemoryCorrectionProposalInputSchema = z
  .object({
    target: tasteMemoryCorrectionTargetSchema,
    clientRequestId: memoryOwnerRequestIdSchema,
  })
  .strict();
export type TasteMemoryCorrectionProposalInput = z.infer<typeof tasteMemoryCorrectionProposalInputSchema>;

export const tasteMemoryOwnerActionSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('confirm_takeaway'),
      ...ownerActionBase,
      candidateRevision: memoryOwnerRevisionSchema,
      takeaway: z.string().trim().min(1).max(500),
    })
    .strict(),
  z
    .object({
      action: z.literal('correct'),
      ...ownerActionBase,
      patch: tasteCorrectionPatchSchema,
    })
    .strict(),
  retireActionSchema,
  hardForgetActionSchema,
]);
export type TasteMemoryOwnerAction = z.infer<typeof tasteMemoryOwnerActionSchema>;
export type TasteDimension = (typeof TASTE_DIMENSIONS)[number];

export interface TasteTakeawayCandidate {
  status: 'pending_owner_confirmation';
  takeaway: string;
  basedOnRevision: string;
  candidateRevision: string;
}

const tastePayload = z.object({
  when: z.string(),
  quotes: z.array(z.string()),
  takeaway: z.string().optional(),
  scene: z.string(),
  tags: z.array(z.string()),
  dimension: z.enum(TASTE_DIMENSIONS).optional(),
  catId: z.string().optional(),
  proposalId: z.string().optional(),
});
const tasteBrowseEntry = z.object({
  ownerUserId: z.string(),
  visibility: z.enum(['public', 'private']),
  sourcePath: z.string(),
  revision: memoryOwnerRevisionSchema,
  status: z.enum(['active', 'retired']),
  payload: tastePayload,
  takeawayCandidate: z.object({
    status: z.literal('pending_owner_confirmation'),
    takeaway: z.string(),
    basedOnRevision: memoryOwnerRevisionSchema,
    candidateRevision: memoryOwnerRevisionSchema,
  }).nullable(),
});
const tasteMemoryIdSchema = z.string().regex(/^taste-[0-9a-f]{24}$/u);
const tasteSearchInput = z.object({
  query: z.string().trim().min(1).max(2000),
  depth: z.enum(['summary', 'raw']),
  limit: z.number().int().min(1).max(20),
}).strict();
export type TasteSearchInput = z.infer<typeof tasteSearchInput>;

const tasteSearchResult = z.object({
  type: z.literal('memory'),
  status: z.literal('ready'),
  results: z.object({
    id: tasteMemoryIdSchema,
    title: z.string(),
    snippet: z.string(),
    displayType: z.literal('品味'),
    authority: z.null(),
    updatedAt: z.string(),
    destination: z.object({ kind: z.literal('taste'), id: tasteMemoryIdSchema, revision: memoryOwnerRevisionSchema }).strict(),
    graph: z.null(),
  }).strict().array(),
  hasMore: z.boolean(),
}).strict();

export const tasteBrowseDispatchSchema = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('taste.list'), input: z.object({}).strict() }).strict(),
  z.object({ operation: z.literal('taste.publication_status'), input: z.object({}).strict() }).strict(),
  z.object({ operation: z.literal('taste.search'), input: tasteSearchInput }).strict(),
  z.object({
    operation: z.literal('taste.get'),
    input: z.object({ memoryId: tasteMemoryIdSchema }).strict(),
  }).strict(),
  z.object({
    operation: z.literal('taste.action_source'),
    input: z.object({ memoryId: tasteMemoryIdSchema }).strict(),
  }).strict(),
]);
export type TasteBrowseDispatchInput = z.infer<typeof tasteBrowseDispatchSchema>;
export type TasteBrowseEntry = z.infer<typeof tasteBrowseEntry>;
export const tasteBrowseOutputSchemas = {
  'taste.list': tasteBrowseEntry.array(),
  'taste.publication_status': z.enum(['not_published', 'published']),
  'taste.search': tasteSearchResult,
  'taste.get': tasteBrowseEntry.nullable(),
  'taste.action_source': z.string().nullable(),
} satisfies Record<TasteBrowseDispatchInput['operation'], z.ZodType>;

/** Optional Taste writes. Earlier admitted archives still implement the browse surface. */
const tasteApprovalFileId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,239}$/u);
const tasteVignetteApprovalSchema = z.object({
  id: tasteApprovalFileId,
  catId: tasteApprovalFileId,
  scene: z.string().min(1).max(8_000),
  quote: z.string().min(1).max(2_000),
  tags: z.array(z.string().min(1).max(160)).min(1).max(24),
  takeaway: z.string().min(1).max(500).optional(),
  dimension: z.enum(TASTE_DIMENSIONS),
  privacy: z.enum(['public', 'sensitive']),
  createdAt: z.number().min(0).max(8_640_000_000_000_000),
  decisionDigest: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  legacyPublicationRecovery: z.literal(true).optional(),
}).strict();
export type TasteVignetteApproval = z.infer<typeof tasteVignetteApprovalSchema>;
const tasteOwnerMutation = z.object({
  memoryId: tasteMemoryIdSchema,
  command: tasteMemoryOwnerActionSchema,
}).strict();
const tasteMutation = tasteOwnerMutation.extend({ sourcePath: z.string() });
export const tasteWriteDispatchSchema = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('taste.approve_vignette'), input: tasteVignetteApprovalSchema }).strict(),
  z.object({ operation: z.literal('taste.mutate'), input: tasteMutation }).strict(),
  z.object({ operation: z.literal('taste.owner_action'), input: tasteOwnerMutation }).strict(),
  z.object({ operation: z.literal('taste.recover'), input: tasteMutation }).strict(),
]);
export type TasteWriteDispatchInput = z.infer<typeof tasteWriteDispatchSchema>;
const tasteMutationErrorSchema = z.enum([
  'candidate_unavailable', 'idempotency_conflict', 'mutation_unavailable', 'not_available',
  'source_unavailable', 'stale_revision',
]);
type TasteMutationError = z.infer<typeof tasteMutationErrorSchema>;
export type { TasteMutationError };
const tasteMutationReceiptSchema = z.object({
  action: z.enum(['confirm_takeaway', 'correct', 'retire', 'hard_forget']),
  memoryId: tasteMemoryIdSchema,
  revision: memoryOwnerRevisionSchema.optional(),
  status: z.enum(['active', 'retired']).optional(),
  forgetScope: z.object({
    canonicalMemory: z.literal('deleted'),
    derivedProjections: z.literal('invalidated'),
    originalSource: z.literal('preserved'),
    immutableAudit: z.literal('retained'),
  }).optional(),
});
export type TasteMutationReceipt = z.infer<typeof tasteMutationReceiptSchema>;
const tasteMutationReply = z.discriminatedUnion('status', [
  z.object({ status: z.literal('applied'), receipt: tasteMutationReceiptSchema }),
  z.object({ status: z.literal('rejected'), error: tasteMutationErrorSchema }),
]);
export const tasteWriteOutputSchemas = {
  'taste.approve_vignette': z.union([
    z.object({ slug: z.string(), path: z.string() }),
    z.object({ error: z.literal('write_failed') }),
  ]),
  'taste.mutate': tasteMutationReply,
  'taste.owner_action': z.union([
    tasteMutationReceiptSchema.extend({ outcome: z.enum(['applied', 'replayed']) }).strict(),
    z.object({ error: tasteMutationErrorSchema }).strict(),
  ]),
  'taste.recover': tasteMutationReceiptSchema.nullable(),
} satisfies Record<TasteWriteDispatchInput['operation'], z.ZodType>;

/** Owner-facing Taste views omit canonical paths and unauthorized navigation coordinates. */
const tasteViewPublication = z.enum(['published', 'not_published']);
const tasteViewTarget = z.object({
  memoryId: tasteMemoryIdSchema,
}).strict();

export const tasteViewDispatchSchema = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('taste.view.list'), input: z.object({}).strict() }).strict(),
  z.object({ operation: z.literal('taste.view.detail'), input: tasteViewTarget.extend({ revision: memoryOwnerRevisionSchema.optional() }) }).strict(),
  z.object({ operation: z.literal('taste.view.source'), input: tasteViewTarget.extend({ revision: memoryOwnerRevisionSchema }) }).strict(),
]);
export type TasteViewDispatch = z.infer<typeof tasteViewDispatchSchema>;
export const tasteViewOperations = tasteViewDispatchSchema.options.map((schema) => schema.shape.operation.value);
export const tasteViewErrorSchema = z.union([
  z.object({ status: z.literal(404), error: z.literal('Unavailable') }).strict(),
  z.object({ status: z.literal(409), error: z.literal('Revision changed') }).strict(),
]);

const tasteViewCount = z.number().int().nonnegative();
const tasteViewCueCounts = z.object({ presented: tasteViewCount, drilled: tasteViewCount, applied: tasteViewCount, dismissed: tasteViewCount }).strict();
const tasteViewLatest = z.object({ at: z.number(), outcome: z.string(), title: z.string().nullable(), threadId: z.string().optional() }).strict();
const tasteViewRecall = z.object({
  namedDelivery: z.object({ counts: tasteViewCueCounts, latest: tasteViewLatest.nullable() }).strict().nullable(),
  search: z.object({ hits: tasteViewCount, opened: tasteViewCount, unverified: tasteViewCount, latest: tasteViewLatest.nullable() }).strict().nullable(),
}).strict().nullable();
const tasteViewApproval = z.union([
  z.object({ status: z.literal('approved'), proposedAt: z.number(), approvedAt: z.number().nullable(), href: z.string().optional() }).strict(),
  z.object({ status: z.enum(['not_recorded', 'unavailable']) }).strict(),
]);
const tasteViewCorrection = z.object({
  proposalId: z.string(),
  status: z.enum(['pending', 'approving', 'approved', 'rejected']),
  expectedRevision: memoryOwnerRevisionSchema,
  reason: memoryCorrectionReasonSchema,
  suggestedPatch: tasteCorrectionPatchSchema,
  sourceCatId: z.string(),
  sourceThreadId: z.string(),
  createdAt: z.number(),
  rejectionReason: z.string().optional(),
}).strict();
const tasteViewEntry = z.object({
  id: tasteMemoryIdSchema,
  revision: memoryOwnerRevisionSchema,
  status: z.enum(['active', 'retired']),
  takeawayCandidate: tasteBrowseEntry.shape.takeawayCandidate,
  pendingCorrectionCount: tasteViewCount,
  type: z.literal('taste'),
  visibility: z.enum(['public', 'private']),
  title: z.string(),
  when: z.string(),
  quotes: z.string().array(),
  scene: z.string(),
  takeaway: z.string().nullable(),
  tags: z.string().array(),
  dimension: z.enum(TASTE_DIMENSIONS).nullable(),
  catId: z.string().nullable(),
  whenRemembered: z.string(),
  approval: tasteViewApproval,
  recall: tasteViewRecall,
}).strict();
const tasteViewCoordinates = z.object({ threadId: z.string().min(1), messageId: z.string().min(1) }).strict();
const tasteViewSourceReady = tasteViewCoordinates.extend({
  status: z.literal('ready'), title: z.string().nullable(), canOpen: z.literal(true), occurredAt: z.number(), speaker: z.string(),
});
const tasteViewSourceResult = z.union([
  tasteViewSourceReady,
  z.object({ status: z.enum(['unavailable', 'not_recorded']), title: z.null(), canOpen: z.literal(false) }).strict(),
]);

export const tasteViewOutputSchemas = {
  'taste.view.list': z.object({
    readStatus: z.enum(['ready', 'partial']),
    publicationStatus: tasteViewPublication,
    entries: tasteViewEntry.array(),
    coverage: z.object({ unverified: tasteViewCount }).strict().nullable(),
    dimensionHints: tasteViewCueCounts.nullable(),
  }).strict(),
  'taste.view.detail': tasteViewEntry.extend({ correctionProposals: tasteViewCorrection.array() }),
  'taste.view.source': tasteViewSourceResult,
} satisfies Record<TasteViewDispatch['operation'], z.ZodType>;

const tasteBrowseSourcePath = z.string().min(1);
export const tasteBrowseProposalReadInputSchema = z.object({ sourcePath: tasteBrowseSourcePath, proposalId: z.string().min(1) }).strict();
export const tasteBrowseCorrectionReadInputSchema = z.object({ sourcePath: tasteBrowseSourcePath }).strict();
export const tasteBrowseThreadReadInputSchema = z.object({ threadId: z.string().min(1) }).strict();
export const tasteBrowseApprovalFactsSchema = z.object({
  createdAt: z.number(), approvedAt: z.number().nullable(), cardRef: tasteViewCoordinates.optional(),
}).strict().nullable();
export const tasteBrowseProvenanceFactsSchema = z.union([
  tasteViewCoordinates.extend({ title: z.string().nullable(), occurredAt: z.number(), speaker: z.string() }).strict(),
  z.object({ state: z.enum(['not_recorded', 'unavailable']) }).strict(),
]);
export const tasteBrowseCorrectionFactsSchema = z.array(tasteViewCorrection.omit({
  expectedRevision: true, reason: true, suggestedPatch: true,
}).extend({ target: tasteMemoryCorrectionTargetSchema }).strict()).max(100);
export const tasteBrowseThreadFactsSchema = z.object({ threadId: z.string(), title: z.string().nullable() }).strict().nullable();

export interface MemoryTasteBrowseSourcePort {
  admitTasteBrowse(request: TasteViewDispatch): Promise<boolean>;
  readTasteBrowseApproval(input: z.infer<typeof tasteBrowseProposalReadInputSchema>): Promise<z.infer<typeof tasteBrowseApprovalFactsSchema>>;
  readTasteBrowseProvenance(input: z.infer<typeof tasteBrowseProposalReadInputSchema>): Promise<z.infer<typeof tasteBrowseProvenanceFactsSchema>>;
  listTasteBrowseCorrections(input: z.infer<typeof tasteBrowseCorrectionReadInputSchema>): Promise<z.infer<typeof tasteBrowseCorrectionFactsSchema>>;
  readTasteBrowseThread(input: z.infer<typeof tasteBrowseThreadReadInputSchema>): Promise<z.infer<typeof tasteBrowseThreadFactsSchema>>;
}

export * from './taste-cue-display.js';
