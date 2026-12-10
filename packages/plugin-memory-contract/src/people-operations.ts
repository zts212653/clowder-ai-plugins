import { z } from 'zod';

import { memoryReadUsageSchema } from './memory-read-usage.js';

import {
  PERSON_MEMORY_CANDIDATE_STATES,
  PERSON_MEMORY_OWNER_ACTION_KINDS,
  PERSON_MEMORY_LIMITS,
  candidateClaimDraftIdSchema,
  candidateClaimDraftSchema,
  candidateInteractionDraftSchema,
  candidateInteractionProposalSchema,
  candidateRelationshipDraftSchema,
  captureCandidateIdSchema,
  interactionEventIdSchema,
  interactionEventSchema,
  materializableClaimPayloadSchema,
  personClaimIdSchema,
  personClaimVersionSchema,
  personForgetRequestIdSchema,
  personIdSchema,
  personIdentityDraftSchema,
  personIdentitySchema,
  personMemoryDeletionReceiptSchema,
  personMemorySourceBundleInputSchema,
  personMemorySourceRefSchema,
  personRelationshipSchema,
  relationshipCardSchema,
  workspaceEntityLinkSchema,
} from './person-memory.js';
import { personMemoryProposalPreflightBlockSchema } from './person-memory-preflight.js';
import { boundedString, timestampSchema } from './person-memory-base.js';
import { peopleCallbackAuthoritySchema } from './people-legacy-read.js';
import {
  DEFERRED_PERSON_MEMORY_RECEIPT_STATES,
  deferredPersonMemoryClerkDispositionInputSchema,
  deferredPersonMemoryInputSchema,
  deferredPersonMemoryReceiptIdSchema,
  writeOpportunityRefV1Schema,
} from './proactive-memory-deferred-receipt.js';
import { proactiveMemoryAbstentionInputSchema } from './proactive-memory-opportunity.js';

const requestId = boundedString(200);
const readRequestId = requestId.optional();
const sourceMessageId = boundedString(240);
const revision = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const count = z.number().int().nonnegative();
const person = { personId: personIdSchema };
const proposal = { proposalId: captureCandidateIdSchema };
const receipt = { receiptId: deferredPersonMemoryReceiptIdSchema };
const candidateState = z.enum(PERSON_MEMORY_CANDIDATE_STATES);
const staleIgnored = z.object({ status: z.literal('stale_ignored') }).strict();
const notAvailable = z.object({ status: z.literal('not_available') }).strict();
const error = z.object({
  error: z.string(), reason: z.string().optional(),
  details: z.array(z.union([
    z.string(),
    z.object({ code: z.string(), path: z.array(z.union([z.string(), z.number()])), message: z.string() }).passthrough(),
  ])).optional(),
}).strict();
const applied = z.enum(['applied', 'replayed']);
const scopedSourceMutation = { ...person, sourceMessageId: sourceMessageId.optional(), requestId };

const claimInput = candidateClaimDraftSchema.omit({ draftId: true, decision: true });
const relationshipInput = candidateRelationshipDraftSchema.omit({ draftId: true, decision: true });

export const peopleProposeInputSchema = z.object({
  person: personIdentityDraftSchema,
  targetPersonId: personIdSchema.optional(),
  claims: z.array(claimInput).max(PERSON_MEMORY_LIMITS.maxClaimsPerCandidate).default([]),
  relationship: relationshipInput.optional(),
  interaction: candidateInteractionProposalSchema.optional(),
  sourceBundle: personMemorySourceBundleInputSchema.optional(),
  replacesProposalId: captureCandidateIdSchema.optional(),
  deferredReceipt: z.object({ ...receipt, claimId: sourceMessageId }).strict().optional(),
  sourceMessageId: sourceMessageId.optional(),
  writeOpportunityRef: writeOpportunityRefV1Schema.optional(),
  clientRequestId: requestId.optional(),
}).strict().superRefine((value, ctx) => {
  const items = value.claims.length + Number(Boolean(value.relationship)) + Number(Boolean(value.interaction));
  if (items < 1 || items > PERSON_MEMORY_LIMITS.maxClaimsPerCandidate) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['claims'],
      message: `proposal must contain 1-${PERSON_MEMORY_LIMITS.maxClaimsPerCandidate} exact-bind items`,
      params: { preflightCode: 'informed_approval_incomplete' },
    });
  }
});

export type PeopleProposeInput = z.infer<typeof peopleProposeInputSchema>;

/** Apply the original evidence budgets with the worker's ordinary-text tokenizer. */
function checkProposalEvidenceBudget(value: PeopleProposeInput, ctx: z.RefinementCtx, countTokens: (text: string) => number) {
  const excerpts = [
    ...value.claims.map((draft) => draft.evidenceExcerpt),
    ...(value.relationship ? [value.relationship.evidenceExcerpt] : []),
    ...(value.interaction
      ? [value.interaction.evidenceExcerpt, ...value.interaction.sources.map((source) => source.evidenceExcerpt)]
      : []),
  ];
  const singleLimit = PERSON_MEMORY_LIMITS.maxEvidenceExcerptTokens;
  const aggregateLimit = PERSON_MEMORY_LIMITS.maxEvidenceExcerptAggregateTokens;
  if (excerpts.some((excerpt) => countTokens(excerpt) > singleLimit)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['claims'],
      message: `each evidence excerpt must be <=${singleLimit} tokens`,
      params: { preflightCode: 'evidence_excerpt_budget_exceeded', budgetKind: 'evidence_excerpt', maxTokens: singleLimit },
    });
  }
  if (countTokens(excerpts.join('\n')) > aggregateLimit) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['claims'],
      message: `evidence excerpts must be <=${aggregateLimit} tokens total`,
      params: { preflightCode: 'evidence_excerpt_budget_exceeded', budgetKind: 'evidence_excerpt_aggregate', maxTokens: aggregateLimit },
    });
  }
}

export const peopleDeferInputSchema = deferredPersonMemoryInputSchema;
export const peopleAbstainInputSchema = proactiveMemoryAbstentionInputSchema;
export const peopleRecallInputSchema = z.object({ alias: boundedString(160), readRequestId }).strict();
export const peopleSubjectProofInputSchema = z.object({ phrase: boundedString(160) }).strict();
export const peopleProposalStatusInputSchema = z.object({ ...proposal, audience: z.literal('browser_owner').optional() }).strict();
export const peopleDrillInputSchema = z.object({
  ...person,
  readRequestId,
  item: z.object({ kind: z.enum(['claim', 'relationship', 'event']), id: requestId }).strict(),
  timeWindow: z.object({ from: count, to: count }).strict(),
}).strict();

export const peopleProposalDecideInputSchema = z.discriminatedUnion('action', [
  z.object({
    ...proposal, action: z.literal('approve'), decisionId: requestId,
    selectedDraftIds: z.array(candidateClaimDraftIdSchema).min(1).max(3),
  }).strict(),
  z.object({ ...proposal, action: z.literal('reject'), decisionId: requestId, feedback: z.unknown().optional() }).strict(),
  z.object({ ...proposal, action: z.literal('undo'), decisionId: requestId, requestId }).strict(),
  z.object({ ...proposal, action: z.literal('not_now'), decisionId: requestId }).strict(),
  z.object({ ...proposal, action: z.literal('withdraw'), decisionId: requestId }).strict(),
]);
export const peopleClaimCorrectInputSchema = z.object({
  ...scopedSourceMutation,
  expectedCurrentClaimId: personClaimIdSchema,
  payload: materializableClaimPayloadSchema,
}).strict();
export const peopleClaimRetireInputSchema = z.object({
  ...scopedSourceMutation, expectedCurrentClaimId: personClaimIdSchema,
}).strict();
export const peopleEventAmendInputSchema = z.object({
  ...scopedSourceMutation,
  expectedEventId: interactionEventIdSchema,
  payload: candidateInteractionDraftSchema.shape.payload,
}).strict();
export const peopleForgetInputSchema = z.union([
  z.object({ ...person, requestId: personForgetRequestIdSchema }).strict(),
  z.object({ ...proposal, requestId: personForgetRequestIdSchema }).strict(),
  z.object({ ...proposal, inspect: z.literal(true) }).strict(),
  z.object({
    ...proposal, requestId: personForgetRequestIdSchema.refine((value) => value.length >= 46),
    expectedRevision: revision, confirmed: z.literal(true),
  }).strict(),
]);
const redactionItem = z.object({ kind: z.enum(['claim', 'event']), id: requestId }).strict();
export const peopleRedactInputSchema = z.object({ ...person, item: redactionItem, requestId }).strict();
export const peopleOwnerListInputSchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).optional(),
  offset: z.coerce.number().int().nonnegative().optional(),
}).strict();
export const peopleOwnerGetInputSchema = z.object({ ...person, deliveryRevision: revision.optional() }).strict();
export const peopleOwnerSourceInputSchema = z.object({
  ...person, kind: z.enum(['person', 'claim', 'relationship', 'event']), itemId: requestId.optional(),
}).strict().superRefine((value, ctx) => {
  if (value.kind !== 'person' && !value.itemId) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['itemId'], message: 'itemId is required' });
  }
});
export const peopleOwnerUsageInputSchema = z.object({ ...person, revision }).strict();
const ownerRequestId = z.string().trim().min(32).max(200).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
export const peopleOwnerActionInputSchema = z.discriminatedUnion('action', [
  z.object({
    ...person, action: z.literal('redact_item'), requestId: ownerRequestId, expectedRevision: revision, confirmed: z.literal(true),
    item: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('claim'), id: personClaimIdSchema }).strict(),
      z.object({ kind: z.literal('event'), id: interactionEventIdSchema }).strict(),
    ]),
  }).strict(),
  z.object({
    ...person, action: z.literal('correct_claim'), requestId: ownerRequestId, expectedRevision: revision,
    claimId: personClaimIdSchema, payload: materializableClaimPayloadSchema,
  }).strict(),
  z.object({
    ...person, action: z.literal('retire_claim'), requestId: ownerRequestId, expectedRevision: revision, claimId: personClaimIdSchema,
  }).strict(),
  z.object({
    ...person, action: z.literal('amend_event'), requestId: ownerRequestId, expectedRevision: revision,
    eventId: interactionEventIdSchema, payload: candidateInteractionDraftSchema.shape.payload,
  }).strict(),
  z.object({
    ...person, action: z.literal('hard_forget_person'),
    requestId: personForgetRequestIdSchema.refine((value) => value.length >= 32, {
      message: 'requestId must contain a high-entropy suffix',
    }),
    expectedPersonRevision: revision, confirmed: z.literal(true),
  }).strict(),
]);

export const peopleDeferredListInputSchema = z.object({
  cursor: z.string().regex(/^\d{1,20}$/).optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
}).strict();
export const peopleDeferredActionInputSchema = z.union([
  z.object({
    ...receipt, action: z.enum(['withdraw', 'forget']),
    requestId: z.string().min(32).max(200).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/),
    expectedRevision: revision, confirmed: z.literal(true),
  }).strict(),
  z.object({ ...receipt, action: z.enum(['withdraw', 'forget']) }).strict(),
  deferredPersonMemoryClerkDispositionInputSchema.extend({ action: z.literal('dispose') }),
]);

function operation<Method extends string, Schema extends z.ZodTypeAny>(method: Method, input: Schema) {
  return z.object({ operation: z.literal(method), input }).strict();
}

const peopleRecallDispatch = operation('people.recall', peopleRecallInputSchema);
const peopleDrillDispatch = operation('people.drill', peopleDrillInputSchema);
const peopleReadAcknowledgement = z.object({
  principal: peopleCallbackAuthoritySchema,
  requestSemantics: z.unknown(),
}).strict();
export const peopleCallbackReadDispatchSchema = z.discriminatedUnion('operation', [
  peopleRecallDispatch.extend({ acknowledgement: peopleReadAcknowledgement }),
  peopleDrillDispatch.extend({ acknowledgement: peopleReadAcknowledgement }),
]);
export type PeopleCallbackReadDispatchInput = z.infer<typeof peopleCallbackReadDispatchSchema>;

export function createPeopleDispatchSchema(countTokens?: (text: string) => number) {
  const propose = countTokens
    ? peopleProposeInputSchema.superRefine((value, ctx) => checkProposalEvidenceBudget(value, ctx, countTokens))
    : peopleProposeInputSchema;
  return z.discriminatedUnion('operation', [
    operation('people.propose', propose),
    operation('people.defer', peopleDeferInputSchema),
    operation('people.abstain', peopleAbstainInputSchema),
    peopleRecallDispatch.extend({ acknowledgement: peopleReadAcknowledgement.optional() }),
    peopleDrillDispatch.extend({ acknowledgement: peopleReadAcknowledgement.optional() }),
    operation('people.subject_proof', peopleSubjectProofInputSchema),
    operation('people.proposal.status', peopleProposalStatusInputSchema),
    operation('people.proposal.decide', peopleProposalDecideInputSchema),
    operation('people.claim.correct', peopleClaimCorrectInputSchema),
    operation('people.claim.retire', peopleClaimRetireInputSchema),
    operation('people.event.amend', peopleEventAmendInputSchema),
    operation('people.forget', peopleForgetInputSchema),
    operation('people.redact', peopleRedactInputSchema),
    operation('people.owner.list', peopleOwnerListInputSchema),
    operation('people.owner.get', peopleOwnerGetInputSchema),
    operation('people.owner.source', peopleOwnerSourceInputSchema),
    operation('people.owner.usage', peopleOwnerUsageInputSchema),
    operation('people.owner.action', peopleOwnerActionInputSchema),
    operation('people.deferred.list', peopleDeferredListInputSchema),
    operation('people.deferred.action', peopleDeferredActionInputSchema),
  ]);
}

/** Structural ABI. Worker dispatch should also bind its tokenizer via createPeopleDispatchSchema. */
export const peopleDispatchSchema = createPeopleDispatchSchema();
export type PeopleDispatchInput = z.infer<typeof peopleDispatchSchema>;

const readUse = { readRequestId, usageRecorded: z.boolean() };
export const peopleReadConflictSchema = z.object({
  status: z.literal(409), error: z.literal('memory_read_request_changed'), readRequestId: requestId,
}).strict();
export const peopleRecallResultSchema = z.union([
  z.discriminatedUnion('status', [
    z.object({
      status: z.literal('resolved'), card: relationshipCardSchema, asOf: timestampSchema, personRevision: revision,
      ...readUse,
    }).strict(),
    z.object({
      status: z.literal('ambiguous'),
      candidates: z.array(z.object({ ...person, displayName: z.string() }).strict()),
      ...readUse,
    }).strict(),
    notAvailable.extend(readUse),
  ]),
  peopleReadConflictSchema,
]);
export const peopleDrillResultSchema = z.union([
  z.discriminatedUnion('status', [
    z.object({
      status: z.literal('ok'),
      projection: z.object({
        kind: z.enum(['claim', 'relationship', 'event']), itemId: z.string(), text: z.string(), sourceRef: personMemorySourceRefSchema,
      }).strict(),
      estimatedTokens: count, personRevision: revision, sourceRevision: revision,
      ...readUse,
    }).strict(),
    notAvailable.extend({ reason: z.literal('owner_action_has_no_message_source').optional(), ...readUse }),
    z.object({ status: z.literal('budget_exceeded'), ...readUse }).strict(),
  ]),
  peopleReadConflictSchema,
]);
export const peopleSubjectProofResultSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('verified'), subjectRef: requestId, currentSupersessionKey: requestId }).strict(),
  z.object({ status: z.literal('unknown') }).strict(),
]);
export const peopleDecisionReceiptSchema = z.object({
  decisionId: requestId, candidateId: captureCandidateIdSchema, ...person,
  state: z.enum(['partially_materialized', 'materialized']),
  selectedDraftIds: z.array(candidateClaimDraftIdSchema),
  materializedClaimIds: z.array(z.string()),
  materializedRelationshipIds: z.array(z.string()),
  materializedEventIds: z.array(z.string()),
  remainingDraftIds: z.array(candidateClaimDraftIdSchema),
  decidedAt: timestampSchema,
}).strict();
export const peopleUndoReceiptSchema = z.object({
  requestId, candidateId: captureCandidateIdSchema, decisionId: requestId, ...person,
  candidateState: z.enum(['pending_approval', 'partially_materialized', 'withdrawn']),
  removed: z.object({ claims: count, relationships: count, events: count, person: count }).strict(),
  verdict: z.literal('undone'), undoneAt: timestampSchema,
}).strict();
const peopleProposalStatusViewSchema = z.object({
  ...proposal,
  status: z.enum(['staged', ...PERSON_MEMORY_CANDIDATE_STATES]),
  remainingDraftIds: z.array(candidateClaimDraftIdSchema),
  publicationState: z.enum(['staged', 'anchored', 'tombstoned', 'legacy_unanchored']),
  hasRetainedWrites: z.literal(true).optional(),
  materialized: z.object({ claims: count, relationships: count, events: count }).strict().optional(),
  undoApplied: z.literal(true).optional(),
  replacesProposalId: captureCandidateIdSchema.optional(),
  replacedByProposalId: captureCandidateIdSchema.optional(),
  approvalCardMessageId: z.string().optional(),
  decisionReceipt: peopleDecisionReceiptSchema.optional(),
  undoReceipt: peopleUndoReceiptSchema.optional(),
}).strict();

export const peopleProposalStatusResultSchema = z.union([peopleProposalStatusViewSchema, error]);
const ownerProposalStatusView = z.object({
  view: peopleProposalStatusViewSchema,
  sourceThreadId: z.string().min(1).nullable(),
}).strict();
export const peopleOwnerProposalStatusResultSchema = z.union([ownerProposalStatusView, error]);
export const peopleProposalDecideResultSchema = z.union([
  peopleDecisionReceiptSchema.extend({ ...proposal, status: z.enum(['partially_materialized', 'materialized']), deduped: z.literal(true).optional() }),
  peopleUndoReceiptSchema.extend({ ...proposal, status: z.enum(['pending_approval', 'partially_materialized', 'withdrawn']), deduped: z.literal(true).optional() }),
  z.object({ ...proposal, status: candidateState, deduped: z.literal(true).optional() }).strict(),
  z.object({ error: z.literal('invalid_feedback'), reason: z.enum(['invalid_input', 'reason_not_allowed']) }).strict(),
  error,
]);
export const peopleProposeResultSchema = z.union([
  z.object({
    candidateId: captureCandidateIdSchema, status: candidateState, messageId: z.string(),
    replacesProposalId: captureCandidateIdSchema.optional(), deduped: z.literal(true).optional(),
  }).strict(),
  staleIgnored,
  error.extend({ preflight: personMemoryProposalPreflightBlockSchema.optional(), draft: z.string().optional() }),
]);
export const peopleDeferResultSchema = z.union([
  z.object({ ...receipt, status: z.enum(DEFERRED_PERSON_MEMORY_RECEIPT_STATES), deduped: z.boolean() }).strict(),
  staleIgnored,
  error.extend({ preflight: personMemoryProposalPreflightBlockSchema.optional(), draft: z.string().optional(), proposalId: captureCandidateIdSchema.optional() }),
]);
export const peopleAbstainResultSchema = z.union([z.object({ status: z.literal('recorded') }).strict(), staleIgnored, error]);
const scopedMutationError = z.object({ outcome: z.enum(['conflict', 'not_available']) }).strict();
export const peopleClaimChangeResultSchema = z.union([
  z.object({ outcome: applied, claim: personClaimVersionSchema }).strict(), scopedMutationError, error,
]);
export const peopleEventAmendResultSchema = z.union([
  z.object({ outcome: applied, event: interactionEventSchema }).strict(), scopedMutationError, error,
]);
export const peopleRedactResultSchema = z.union([
  z.object({ outcome: applied, item: redactionItem }).strict(),
  z.object({ outcome: z.enum(['not_available', 'conflict', 'stale_revision']) }).strict(), error,
]);
export const peopleForgetResultSchema = z.union([
  personMemoryDeletionReceiptSchema,
  z.object({ result: personMemoryDeletionReceiptSchema }).strict(),
  z.object({ outcome: z.enum(['purged', 'already_absent']), receipt: personMemoryDeletionReceiptSchema }).strict(),
  z.object({ outcome: z.literal('eligible'), count, revision, proposalIds: z.array(captureCandidateIdSchema) }).strict(),
  z.object({ outcome: z.enum(['absent', 'person_bound', 'conflict', 'stale_revision']) }).strict(),
  error,
]);

const personSummary = {
  ...person, displayName: z.string(), aliases: z.array(z.string()),
  status: personIdentitySchema.innerType().shape.status, createdAt: timestampSchema, updatedAt: timestampSchema,
};
const interactionShape = interactionEventSchema.innerType().shape;
const relationshipShape = personRelationshipSchema.innerType().shape;
const claimShape = personClaimVersionSchema.innerType().shape;
const relationshipOverview = z.object({
  relationshipId: relationshipShape.relationshipId, status: relationshipShape.status,
}).strict();
const interactionOverview = z.object({
  eventId: interactionEventIdSchema, eventKind: interactionShape.eventKind, headline: interactionShape.headline,
  occurredAt: interactionShape.occurredAt, recordedAt: timestampSchema,
}).strict();
const ownerPersonListEntry = z.object({
  ...personSummary, currentClaimCount: count, activeInteractionCount: count,
  relationship: relationshipOverview.extend({ recordedAt: timestampSchema }).nullable(),
  latestInteraction: interactionOverview.nullable(),
}).strict();
export const peopleOwnerListResultSchema = z.discriminatedUnion('readStatus', [
  z.object({
    readStatus: z.literal('ready'), entries: z.array(ownerPersonListEntry),
    meta: z.object({ count, limit: count, offset: count, hasMore: z.boolean(), nextOffset: count.optional() }).strict(),
  }).strict(),
  z.object({ readStatus: z.literal('unavailable'), entries: z.array(z.never()), error: z.string() }).strict(),
]);
const ownerSourceRef = z.object({ threadId: z.string(), messageId: z.string() }).strict();
const ownerPersonProposal = z.object({
  ...proposal, status: candidateState, displayName: z.string(), remainingDraftIds: z.array(z.string()),
  sourceCatId: z.string(), sourceThreadId: z.string(), createdAt: timestampSchema,
  decisionEndpointBase: z.literal('/api/person-memory-proposals'), approvalState: z.literal('anchored'),
  approvalCardRef: ownerSourceRef.optional(), replacesProposalId: captureCandidateIdSchema.optional(),
}).strict();
export const peopleOwnerGetResultSchema = z.union([
  z.object({
    ...personSummary, personRevision: revision, readRevision: revision.nullable(), sourceCount: count,
    workspaceEntity: workspaceEntityLinkSchema.pick({ state: true, checkedAt: true }).optional(),
    claims: z.array(z.object({
      claimId: personClaimIdSchema, revision, payload: claimShape.payload, status: claimShape.status,
      recordedAt: timestampSchema, validFrom: claimShape.validFrom, validTo: claimShape.validTo,
      supersedesClaimId: claimShape.supersedesClaimId, sourceCount: count, approvedText: z.string().optional(),
    }).strict()),
    relationships: z.array(relationshipOverview.extend({
      createdAt: timestampSchema, sourceCount: count,
      transitions: z.array(z.object({ status: relationshipShape.status, recordedAt: timestampSchema, sourceCount: count }).strict()),
    })),
    interactions: z.array(interactionOverview.extend({
      revision, relationshipId: interactionShape.relationshipId, status: interactionShape.status,
      duration: interactionShape.duration, importanceOrTopic: interactionShape.importanceOrTopic,
      uncertaintyNotes: interactionShape.uncertaintyNotes, amendsEventId: interactionShape.amendsEventId,
      sourceCount: count,
    })),
    proposals: z.array(ownerPersonProposal),
    truncation: z.object({ claims: z.boolean(), relationships: z.boolean(), interactions: z.boolean(), proposals: z.boolean() }).strict(),
  }).strict(),
  error,
]);
export const peopleOwnerSourceResultSchema = z.union([
  z.object({
    status: z.literal('ready'),
    sources: z.array(z.discriminatedUnion('kind', [
      ownerSourceRef.extend({
        kind: z.literal('message'), title: z.string().nullable(), occurredAt: timestampSchema,
        speaker: z.string(), canOpen: z.literal(true),
      }),
      z.object({ kind: z.literal('owner_action'), label: z.string(), occurredAt: timestampSchema, canOpen: z.literal(false) }).strict(),
    ])),
  }).strict(),
  z.object({ status: z.literal('unavailable'), sources: z.array(z.never()) }).strict(),
  error,
]);
export const peopleOwnerUsageResultSchema = z.union([memoryReadUsageSchema, error]);
export const peopleOwnerActionResultSchema = z.union([
  z.object({ action: z.literal('redact_item'), outcome: applied, item: redactionItem }).strict(),
  z.object({
    action: z.enum(PERSON_MEMORY_OWNER_ACTION_KINDS), outcome: applied, itemId: z.string().optional(),
    revision: revision.optional(), receipt: personMemoryDeletionReceiptSchema.optional(),
  }).strict(),
  error,
]);
export const peopleDeferredListResultSchema = z.union([
  z.object({
    entries: z.array(z.object({
      ...receipt, revision, subject: z.string().optional(), state: z.enum(DEFERRED_PERSON_MEMORY_RECEIPT_STATES),
      createdAt: timestampSchema, updatedAt: timestampSchema, sourceCount: count,
      pendingAction: z.literal('forget').optional(), proposalId: captureCandidateIdSchema.optional(),
      proposalSection: z.enum(['pending', 'history']).optional(),
    }).strict()),
    nextCursor: z.string().nullable(),
  }).strict(),
  error,
]);
export const peopleDeferredActionResultSchema = z.union([
  z.object({ action: z.enum(['forget', 'withdraw']), outcome: applied }).strict(),
  z.object({ ...receipt, status: z.literal('withdrawn'), replayed: z.boolean() }).strict(),
  z.object({ ...receipt, status: z.enum(['already_absent', 'purged', 'awaiting_confirmation', 'not_actionable']) }).strict(),
  error.extend({ proposalId: captureCandidateIdSchema.optional() }),
]);

export const peopleOutputSchemas = {
  'people.propose': peopleProposeResultSchema,
  'people.defer': peopleDeferResultSchema,
  'people.abstain': peopleAbstainResultSchema,
  'people.recall': peopleRecallResultSchema,
  'people.drill': peopleDrillResultSchema,
  'people.subject_proof': peopleSubjectProofResultSchema,
  'people.proposal.status': z.union([peopleProposalStatusResultSchema, ownerProposalStatusView]),
  'people.proposal.decide': peopleProposalDecideResultSchema,
  'people.claim.correct': peopleClaimChangeResultSchema,
  'people.claim.retire': peopleClaimChangeResultSchema,
  'people.event.amend': peopleEventAmendResultSchema,
  'people.forget': peopleForgetResultSchema,
  'people.redact': peopleRedactResultSchema,
  'people.owner.list': peopleOwnerListResultSchema,
  'people.owner.get': peopleOwnerGetResultSchema,
  'people.owner.source': peopleOwnerSourceResultSchema,
  'people.owner.usage': peopleOwnerUsageResultSchema,
  'people.owner.action': peopleOwnerActionResultSchema,
  'people.deferred.list': peopleDeferredListResultSchema,
  'people.deferred.action': peopleDeferredActionResultSchema,
} satisfies Record<PeopleDispatchInput['operation'], z.ZodType>;
