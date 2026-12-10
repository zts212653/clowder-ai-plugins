import { z } from 'zod';
import {
  type CueEnvelopeV1,
  type RecallOpportunityV1,
  type RecallResolverFamily,
  RECALL_RESOLVER_FAMILIES,
  acceptedDecisionRequiredOpportunityV1Schema,
  approvedTasteInvokedOpportunityV1Schema,
  authorizedTaskSourcesOpportunityV1Schema,
  deliveryDecisionOpportunityV1Schema,
  freshContextSourcesOpportunityV1Schema,
  judgmentSurfaceEnteredOpportunityV1Schema,
  ownedSeedAvailableOpportunityV1Schema,
  profileRevisionAvailableOpportunityV1Schema,
  projectSourceRequiredOpportunityV1Schema,
  recallScopeV1Schema,
  recentEventAvailableOpportunityV1Schema,
  subjectSeenOpportunityV1Schema,
  threadOpenedOpportunityV1Schema,
} from './memory-cue.js';
import { contextSourceEvidenceV1Schema } from './memory-cue-context.js';

const seedFields = { kind: true, producer: true, payload: true, occurredAt: true } as const;
export const cueInvocationSeedSchema = z.discriminatedUnion('kind', [
  acceptedDecisionRequiredOpportunityV1Schema.pick(seedFields),
  approvedTasteInvokedOpportunityV1Schema.pick(seedFields),
  authorizedTaskSourcesOpportunityV1Schema.pick(seedFields),
  deliveryDecisionOpportunityV1Schema.pick(seedFields),
  freshContextSourcesOpportunityV1Schema.pick(seedFields),
  judgmentSurfaceEnteredOpportunityV1Schema.pick(seedFields),
  ownedSeedAvailableOpportunityV1Schema.pick(seedFields),
  profileRevisionAvailableOpportunityV1Schema.pick(seedFields),
  projectSourceRequiredOpportunityV1Schema.pick(seedFields),
  recentEventAvailableOpportunityV1Schema.pick(seedFields),
  subjectSeenOpportunityV1Schema.pick(seedFields),
  threadOpenedOpportunityV1Schema.pick(seedFields),
]);
export type CueInvocationSeed = z.infer<typeof cueInvocationSeedSchema>;

export const cueInvocationOmissions = [
  'scope_unavailable',
  'owner_mismatch',
  'source_unavailable',
  'source_corrected',
  'source_forgotten',
  'scope_revoked',
  'superseded',
  'expired',
  'index_stale',
  'index_revision_unverified',
  'degraded',
  'timeout',
  'invocation_budget_exhausted',
  'duplicate',
] as const;
export type CueInvocationOmission = (typeof cueInvocationOmissions)[number];

const id = z.string().min(1).max(500);
const instant = z.number().int().nonnegative();
const version = z.number().int().positive();
export const cueInvocationDeliveryReceiptSchema = z
  .object({
    cueId: id,
    event: z
      .object({
        cueId: id,
        opportunityId: id,
        scope: recallScopeV1Schema,
        consumerCatId: z.string().min(1).max(120).optional(),
        resolverFamily: z.enum(RECALL_RESOLVER_FAMILIES),
        sourceAnchor: id,
        sourceRevision: id,
        axis: z.literal('consumption'),
        consumptionOutcome: z.literal('presented'),
        catalogVersion: version,
        resolverVersion: version,
        occurredAt: instant,
      })
      .strict(),
  })
  .strict();
export type CueInvocationDeliveryReceipt = z.infer<typeof cueInvocationDeliveryReceiptSchema>;
export const cueInvocationConfirmationSchema = z.object({ generationId: id, evidenceRef: id }).strict();
export type CueInvocationConfirmation = z.infer<typeof cueInvocationConfirmationSchema>;

const asOf = z.object({ kind: z.literal('version'), value: id }).strict();
const textKey = z.string().min(1);
const invalidator = z.object({ owner: id, ref: textKey }).strict();
const ceiling = z.enum(['historical_clue', 'pointer']);
const envelope = z
  .object({
    candidate: z
      .object({
        subjectKey: textKey,
        asOf,
        sourceTier: z.literal('T2'),
        requested: z.enum(['clue', 'pointer']),
        epistemicCeiling: ceiling,
        historicalClueAdmission: z
          .object({ entryVersion: id, policyRef: id, sourceAnchor: id, sourceRevision: id })
          .strict()
          .optional(),
        invalidator: invalidator.optional(),
      })
      .strict(),
    segments: z.object({ pointer: z.string(), clue: z.string().optional() }).strict(),
    admission: z
      .object({
        opportunityId: id,
        opportunityKind: z.literal('recall'),
        producerOwner: id,
        consumerScope: recallScopeV1Schema.extend({ kind: z.literal('invocation') }).strict(),
        entryVersion: id,
        subjectKey: textKey,
        asOf,
        sourceRefs: z.array(id),
        eligibleSurfaces: z.array(z.enum(['dynamic_context', 'pointer'])),
        presentationPolicyRef: id,
        tokenBudget: version,
        dedupeKey: z.string().min(1),
        expiresAt: instant,
        invalidators: z.array(invalidator),
        epistemicCeiling: ceiling,
      })
      .strict(),
    receipt: cueInvocationDeliveryReceiptSchema,
    validateSource: z.boolean(),
  })
  .strict();
export type CueInvocationPresentationEnvelope = z.infer<typeof envelope>;

export const cueContextReservationSchema = z
  .object({
    variant: z.enum(['fresh_context_sources', 'authorized_task_sources']),
    sourceMessageId: z.string().min(1).max(200),
    contextEpoch: version,
    evidence: contextSourceEvidenceV1Schema,
    occurredAt: instant,
    ingress: z
      .object({
        kind: z.enum(['owner', 'queue_agent']),
        sourceMessageId: z.string().min(1).max(200),
        freshOwnerOpening: z.literal(true).optional(),
        actionSuccessorFence: z
          .object({
            leaseId: z.string().min(1),
            generation: version,
            dispatchId: z.string().min(1),
            terminalPredicateDigest: z.string().optional(),
            invocationLineageRef: z.string().optional(),
          })
          .strict()
          .optional(),
      })
      .strict(),
    authorityDigest: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();
export type CueContextReservation = z.infer<typeof cueContextReservationSchema>;

export const cuePresentationOmissionSchema = z
  .object({
    receipt: cueInvocationDeliveryReceiptSchema,
    reason: z.enum(['invocation_budget_exhausted', 'duplicate', 'source_unavailable', 'superseded', 'expired']),
    occurredAt: instant,
  })
  .strict();

const empty = z.object({}).strict();
export const cueInvocationDispatchSchema = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('cue.invocation.reserve_context'), input: empty }).strict(),
  z.object({ operation: z.literal('cue.invocation.omit_context'), input: empty }).strict(),
  z.object({ operation: z.literal('cue.invocation.resolve'), input: empty }).strict(),
  z.object({ operation: z.literal('cue.invocation.validate'), input: empty }).strict(),
  z.object({ operation: z.literal('cue.invocation.presented'), input: empty }).strict(),
]);
export const cueInvocationOperations = cueInvocationDispatchSchema.options.map(({ shape }) => shape.operation.value);
export const cueInvocationOutputSchemas = {
  'cue.invocation.reserve_context': z.object({ recorded: z.literal(true) }).strict(),
  'cue.invocation.omit_context': z.object({ recorded: z.literal(true) }).strict(),
  'cue.invocation.resolve': z
    .object({
      promptSegment: z.string(),
      admittedOpportunityIds: z.array(id),
      omittedOpportunityIds: z.array(id),
      deliveryReceipts: z.array(cueInvocationDeliveryReceiptSchema),
      presentationEnvelopes: z.array(envelope),
    })
    .strict(),
  'cue.invocation.validate': z.object({ current: z.boolean() }).strict(),
  'cue.invocation.presented': z.object({ recorded: z.literal(true) }).strict(),
} satisfies Record<(typeof cueInvocationOperations)[number], z.ZodType<unknown>>;

export const cueNativeProfileOpeningReceiptSchema = z
  .object({
    scope: recallScopeV1Schema,
    consumerCatId: z.string().trim().min(1).max(120),
    sourceRevision: id,
    requestGenerationId: id,
    observedAt: instant,
  })
  .strict();
export type CueNativeProfileOpeningReceipt = z.infer<typeof cueNativeProfileOpeningReceiptSchema>;

export type CueInvocationScope =
  | { phase: 'reserve_context'; reservation: CueContextReservation }
  | { phase: 'omit_context'; omission: z.infer<typeof cuePresentationOmissionSchema> }
  | { phase: 'resolve'; now: number; seeds: readonly CueInvocationSeed[] }
  | { phase: 'validate'; receipt: CueInvocationDeliveryReceipt }
  | {
      phase: 'presented';
      origin?: 'invocation_cues';
      receipts: readonly CueInvocationDeliveryReceipt[];
      confirmation: CueInvocationConfirmation;
    }
  | { phase: 'presented'; origin: 'profile_opening'; receipt: CueNativeProfileOpeningReceipt };

export interface MemoryCueInvocationPort {
  /** Bound to the current invocation. Presented scope is issued by the observed carrier path. */
  dispatchScope(): Promise<CueInvocationScope>;
  projectCueFamily(input: {
    opportunity: RecallOpportunityV1;
    family: RecallResolverFamily;
    expiresAt: number;
    now: number;
    /** Reserve from the same invocation-local source account used for admission and final reads. */
    contextReserveMs?: 200;
  }): Promise<{ cues: readonly CueEnvelopeV1[]; omissions: readonly CueInvocationOmission[] }>;
  validateCueSource(input: {
    receipt: CueInvocationDeliveryReceipt;
  }): Promise<{ status: 'ready' } | { status: 'omitted'; reason: CueInvocationOmission }>;
}
