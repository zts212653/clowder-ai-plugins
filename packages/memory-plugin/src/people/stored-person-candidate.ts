import {
  captureCandidateIdSchema, candidateClaimDraftIdSchema, candidateClaimDraftSchema,
  peopleDecisionReceiptSchema, peopleUndoReceiptSchema, PERSON_MEMORY_CANDIDATE_STATES, personIdSchema,
  personMemorySourceRefSchema,
} from '@clowder-ai/plugin-memory-contract/people';
import { z } from 'zod';

export const storedPersonCandidateSchema = z.object({
  ownerUserId: z.string(),
  candidateId: captureCandidateIdSchema,
  state: z.enum(['staged', ...PERSON_MEMORY_CANDIDATE_STATES]),
  remainingDraftIds: candidateClaimDraftIdSchema.array(),
  targetPersonId: personIdSchema.optional(),
  materializedPersonId: personIdSchema.optional(),
  personDraft: z.object({ displayName: z.string() }).optional(),
  requesterCatId: z.string().optional(),
  sourceMessageRef: personMemorySourceRefSchema.optional(),
  createdAt: z.number().int().nonnegative().optional(),
  claimDrafts: z.array(z.unknown()).default([]).transform((entries) => entries.flatMap((entry) => {
    const accepted = candidateClaimDraftSchema.safeParse(entry);
    return accepted.success ? [accepted.data] : [];
  })),
  publication: z.discriminatedUnion('state', [
    z.object({ state: z.literal('anchored'), envelope: z.object({ approvalCardRef: z.object({ messageId: z.string(), threadId: z.string().optional() }) }) }),
    z.object({ state: z.literal('staged') }),
    z.object({ state: z.literal('tombstoned') }),
    z.object({ state: z.literal('legacy_unanchored') }),
  ]),
  approval: z.object({ approvedDraftIds: z.string().array() }).optional(),
  replacesProposalId: captureCandidateIdSchema.optional(),
  replacedByProposalId: captureCandidateIdSchema.optional(),
  latestDecisionReceipt: peopleDecisionReceiptSchema.optional(),
  latestUndoReceipt: peopleUndoReceiptSchema.optional(),
});

export type StoredPersonMemoryCandidate = z.infer<typeof storedPersonCandidateSchema>;
