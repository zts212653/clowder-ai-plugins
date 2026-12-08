import { z } from 'zod';

import {
  humanDispositionFeedbackInputSchema,
  humanDispositionLedgerReceiptSchema,
} from './human-disposition-feedback.js';
import { captureCandidateIdSchema, personIdSchema, personMemorySuppressionTokenSchema } from './person-memory.js';

const proposalId = captureCandidateIdSchema;
const raw = z.string().min(1);
export const peopleDispositionMembershipSchema = z.object({
  proposalId, personId: personIdSchema, membership: z.enum(['materialized', 'target']),
}).strict();
export const peopleDispositionBindingReadSchema = z.object({ rootProposalId: proposalId }).strict();
export const peopleDispositionLocatorReadSchema = z.object({
  handle: z.string().regex(/^f281_lineage_[A-Za-z0-9_-]{43}$/),
}).strict();
export const peopleDispositionSuppressionReadSchema = z.object({ proposalId }).strict();

const base = {
  proposalId,
  expectedCandidateRaw: raw,
  updatedCandidateRaw: raw,
  decisionId: z.string().trim().min(1).max(200),
  decidedAt: z.number().int().nonnegative(),
  feedback: humanDispositionFeedbackInputSchema.optional(),
};
const ledger = {
  rootProposalId: proposalId,
  suppression: personMemorySuppressionTokenSchema,
  previousBindingRaw: raw,
  updatedBindingRaw: raw,
  lineageLocatorRaw: raw,
  decisionLocatorRaw: raw,
  receipt: humanDispositionLedgerReceiptSchema,
};
export const peopleRejectCommitSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('legacy'), ...base,
    suppression: personMemorySuppressionTokenSchema.optional(),
    personId: personIdSchema.optional(),
  }).strict(),
  z.object({ kind: z.literal('person_lineage'), ...base, ...ledger,
    personId: personIdSchema,
    members: z.array(z.object({ proposalId, membership: z.enum(['materialized', 'target']) }).strict()).min(1).max(32),
  }).strict(),
  z.object({ kind: z.literal('proposal_lineage'), ...base, ...ledger }).strict(),
]);

export const peopleRejectCommitResultSchema = z.enum([
  'UPDATED', 'REPLAYED', 'SNAPSHOT_CONFLICT', 'DECISION_RECEIPT_COLLISION', 'LINEAGE_HANDLE_COLLISION',
  'NOT_AVAILABLE', 'CONFLICT', 'LEGACY_UNMIGRATED', 'INVARIANT_FAILURE', 'BINDING_CONFLICT',
]);
export type PeopleRejectCommit = z.infer<typeof peopleRejectCommitSchema>;

export interface MemoryPeopleDispositionPort {
  checkDispositionCandidate(input: z.infer<typeof peopleDispositionMembershipSchema>): Promise<boolean>;
  readDispositionBinding(input: z.infer<typeof peopleDispositionBindingReadSchema>): Promise<string | null>;
  readDispositionLocator(input: z.infer<typeof peopleDispositionLocatorReadSchema>): Promise<string | null>;
  readDispositionSuppression(input: z.infer<typeof peopleDispositionSuppressionReadSchema>): Promise<string | null>;
  commitRejection(input: PeopleRejectCommit): Promise<z.infer<typeof peopleRejectCommitResultSchema>>;
}
