import { z } from 'zod';
import { captureCandidateIdSchema, personForgetRequestIdSchema, personIdSchema } from './person-memory-base.js';
import type { PersonMemoryDeletionReceipt } from './person-memory.js';
import { deferredPersonMemoryReceiptIdSchema } from './proactive-memory-deferred-receipt.js';

export const peopleProposalForgetInspectSchema = z.object({
  operation: z.literal('people.forget'),
  input: z.object({
    proposalId: captureCandidateIdSchema,
    inspect: z.literal(true),
  }).strict(),
}).strict();

const ledgerRef = z.string().trim().min(1).max(500);
export const peopleProposalForgetKeySchema = z.discriminatedUnion('family', [
  z.object({
    family: z.enum(['candidate', 'candidateOwner', 'candidatePerson', 'suppression', 'dispositionBinding']),
    id: captureCandidateIdSchema,
  }).strict(),
  z.object({ family: z.literal('dispositionLineageLocator'), id: z.string().regex(/^f281_lineage_[A-Za-z0-9_-]{43}$/) }).strict(),
  z.object({ family: z.literal('dispositionDecisionLocator'), id: z.string().regex(/^f281_receipt_[A-Za-z0-9_-]{43}$/) }).strict(),
  z.object({ family: z.literal('deferredReceipt'), id: deferredPersonMemoryReceiptIdSchema }).strict(),
]);
export type PeopleProposalForgetKey = z.infer<typeof peopleProposalForgetKeySchema>;

export const peopleProposalForgetDispositionSchema = z.object({
  receiptRef: ledgerRef,
  subjectRef: ledgerRef,
}).strict();
export const peopleProposalForgetDispositionSnapshotSchema = z.object({
  receiptRaw: z.string().nullable(),
  ownerScore: z.string().nullable(),
  subjectScore: z.string().nullable(),
}).strict();

export const peopleProposalForgetPreviewSchema = z.union([
  z.object({
    outcome: z.literal('eligible'),
    count: z.number().int().min(1).max(32),
    revision: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    proposalIds: captureCandidateIdSchema.array().min(1).max(32),
  }).strict(),
  z.object({ outcome: z.enum(['absent', 'person_bound', 'conflict']) }).strict(),
]);
export type PeopleProposalForgetPreview = z.infer<typeof peopleProposalForgetPreviewSchema>;

export interface MemoryPeopleProposalForgetReadStore {
  /** Authority comes from the owner route and is bound to the exact starting proposal. */
  admitProposalForgetInspect(input: { proposalId: z.infer<typeof captureCandidateIdSchema> }): Promise<boolean>;
  readProposalForgetValue(key: PeopleProposalForgetKey): Promise<string | null>;
  readProposalForgetDisposition(
    input: z.infer<typeof peopleProposalForgetDispositionSchema>,
  ): Promise<z.infer<typeof peopleProposalForgetDispositionSnapshotSchema>>;
}

const confirmed = z.literal(true);
const revision = z.string().regex(/^sha256:[a-f0-9]{64}$/);
export const peopleConfirmedForgetScopeSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('browser_proposal'),
    proposalId: captureCandidateIdSchema,
    requestId: personForgetRequestIdSchema.refine((id) => id.length >= 46),
    expectedRevision: revision,
    confirmed,
  }).strict(),
  z.object({
    kind: z.literal('browser_person'),
    personId: personIdSchema,
    requestId: personForgetRequestIdSchema.refine((id) => id.length >= 32),
    expectedPersonRevision: revision,
    confirmed,
  }).strict(),
]);
export type PeopleConfirmedForgetScope = z.infer<typeof peopleConfirmedForgetScopeSchema>;

type ProposalPurgeResult =
  | { outcome: 'purged' | 'already_absent'; receipt: PersonMemoryDeletionReceipt }
  | { outcome: 'person_bound' | 'conflict' | 'stale_revision' };
type PersonPurgeResult =
  | { action: 'hard_forget_person'; outcome: 'applied' | 'replayed'; receipt: PersonMemoryDeletionReceipt }
  | { action: 'hard_forget_person'; outcome: 'not_available' | 'stale_revision' | 'source_unavailable' |
      'idempotency_conflict' | 'mutation_unavailable' };

/** Native authorization binds browser confirmation before checking the receipt or taking a purge fence. */
export interface MemoryPeopleConfirmedForgetStore {
  commitConfirmedPeopleForget(input: Extract<PeopleConfirmedForgetScope, { kind: 'browser_proposal' }>): Promise<ProposalPurgeResult>;
  commitConfirmedPeopleForget(input: Extract<PeopleConfirmedForgetScope, { kind: 'browser_person' }>): Promise<PersonPurgeResult>;
}
