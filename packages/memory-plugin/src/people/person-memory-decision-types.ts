import {
  type CandidateClaimDraftId,
  type CaptureCandidateId,
  type PersonId,
  PERSON_MEMORY_CANDIDATE_STATES,
  candidateClaimDraftIdSchema,
  candidateClaimDraftSchema,
  candidateInteractionDraftSchema,
  candidateRelationshipDraftSchema,
  captureCandidateIdSchema,
  deferredPersonMemoryReceiptIdSchema,
  peopleDecisionReceiptSchema,
  humanDispositionFeedbackInputSchema,
  humanDispositionLedgerEntrySchema,
  peopleUndoReceiptSchema,
  personIdSchema,
  personIdentityDraftSchema,
  personMemoryResolvedSourceBundleSchema,
  personMemorySourceRefSchema,
  writeOpportunityLineageV1Schema,
} from '@clowder-ai/plugin-memory-contract/people';
import { z } from 'zod';

/** Only parsed canonical inputs are transformed. Unconsumed legacy fields stay in the Redis candidate. */
const candidate = z.object({
  candidateId: captureCandidateIdSchema,
  ownerUserId: z.string().min(1),
  requesterCatId: z.string().min(1),
  state: z.enum(['staged', ...PERSON_MEMORY_CANDIDATE_STATES]),
  publication: z.object({ state: z.enum(['staged', 'anchored', 'tombstoned', 'legacy_unanchored']) }).passthrough(),
  sourceMessageRef: personMemorySourceRefSchema,
  sourceBundle: personMemoryResolvedSourceBundleSchema.optional(),
  personDraft: personIdentityDraftSchema.optional(),
  claimDrafts: candidateClaimDraftSchema.array(),
  relationshipDraft: candidateRelationshipDraftSchema.optional(),
  interactionDraft: candidateInteractionDraftSchema.optional(),
  remainingDraftIds: candidateClaimDraftIdSchema.array(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative().optional(),
  closedAt: z.number().int().nonnegative().optional(),
  notNowAt: z.number().int().nonnegative().optional(),
  replacesProposalId: captureCandidateIdSchema.optional(),
  replacedByProposalId: captureCandidateIdSchema.optional(),
  targetPersonId: personIdSchema.optional(),
  materializedPersonId: personIdSchema.optional(),
  deltaFingerprint: z.string().optional(),
  deferredReceiptId: deferredPersonMemoryReceiptIdSchema.optional(),
  writeOpportunityLineage: writeOpportunityLineageV1Schema.optional(),
  deferredReceiptClaimId: z.string().optional(),
  deferredReceiptProcessorInvocationId: z.string().optional(),
  latestHumanDisposition: humanDispositionFeedbackInputSchema.optional(),
  humanDispositionLedgerEntry: humanDispositionLedgerEntrySchema.optional(),
  dispositionLineageBindingKey: z.string().trim().min(1).optional(),
  latestDecisionId: z.string().optional(),
  latestDecisionReceipt: peopleDecisionReceiptSchema.optional(),
  latestUndoReceipt: peopleUndoReceiptSchema.optional(),
  approval: z.object({ approvedDraftIds: z.string().array(), authorizedAt: z.number().int().nonnegative() }).passthrough().optional(),
}).passthrough();

export type StoredPersonMemoryCandidate = z.infer<typeof candidate>;
export function parseStoredCandidate(raw: string | null): StoredPersonMemoryCandidate | null {
  return raw ? candidate.parse(JSON.parse(raw)) : null;
}

export type PersonMemoryDecisionReceipt = z.infer<typeof peopleDecisionReceiptSchema>;
export type PersonMemoryUndoReceipt = z.infer<typeof peopleUndoReceiptSchema>;
export type PersonMemoryDecisionResult =
  | { outcome: 'applied' | 'replayed'; receipt: PersonMemoryDecisionReceipt }
  | { outcome: 'conflict' | 'not_available' };
export type PersonMemoryUndoResult =
  | { outcome: 'applied' | 'replayed'; receipt: PersonMemoryUndoReceipt }
  | { outcome: 'conflict' | 'not_available' };
export interface ApprovePersonMemoryDraftsInput {
  ownerUserId: string;
  candidateId: CaptureCandidateId;
  selectedDraftIds: CandidateClaimDraftId[];
  decisionId: string;
  authorizedAt: number;
}
export interface UndoPersonMemoryDecisionInput {
  ownerUserId: string;
  candidateId: CaptureCandidateId;
  decisionId: string;
  requestId: string;
  undoneAt: number;
}

/** Worker-local address adapter. Only declared family/coordinate objects cross the port. */
export interface PeopleDecisionStorage {
  get(key: string): Promise<string | null>;
  zrange(key: string, from: 0, to: -1): Promise<readonly string[]>;
  commitApproval(keys: readonly string[], args: {
    owner: string; proposalId: string; updatedCandidate: string; decidedAt: number; decisionReceipt: string;
    plan: string; expectedCandidateRaw: string;
  }): Promise<unknown>;
  commitUndo(keys: readonly string[], args: {
    owner: string; proposalId: string; decisionId: string; updatedCandidate: string; undoReceipt: string;
    plan: string; expectedCandidateRaw: string; now: number; pendingAction: 'keep_pending' | 'remove_pending';
  }): Promise<unknown>;
}
