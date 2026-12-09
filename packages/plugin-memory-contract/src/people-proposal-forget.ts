import { z } from 'zod';
import { captureCandidateIdSchema, personForgetRequestIdSchema, personIdSchema } from './person-memory-base.js';
import { type PersonMemoryDeletionReceipt, personMemoryDeletionReceiptSchema } from './person-memory.js';
import {
  deferredPersonMemoryReceiptIdSchema,
  deferredRegistryBindingSchema,
} from './proactive-memory-deferred-receipt.js';

export const peopleProposalForgetInspectSchema = z
  .object({
    operation: z.literal('people.forget'),
    input: z
      .object({
        proposalId: captureCandidateIdSchema,
        inspect: z.literal(true),
      })
      .strict(),
  })
  .strict();

const ledgerRef = z.string().trim().min(1).max(500);
export const peopleProposalForgetKeySchema = z.discriminatedUnion('family', [
  z
    .object({
      family: z.enum(['candidate', 'candidateOwner', 'candidatePerson', 'suppression', 'dispositionBinding']),
      id: captureCandidateIdSchema,
    })
    .strict(),
  z
    .object({
      family: z.literal('dispositionLineageLocator'),
      id: z.string().regex(/^f281_lineage_[A-Za-z0-9_-]{43}$/),
    })
    .strict(),
  z
    .object({
      family: z.literal('dispositionDecisionLocator'),
      id: z.string().regex(/^f281_receipt_[A-Za-z0-9_-]{43}$/),
    })
    .strict(),
  z.object({ family: z.literal('deferredReceipt'), id: deferredPersonMemoryReceiptIdSchema }).strict(),
]);
export type PeopleProposalForgetKey = z.infer<typeof peopleProposalForgetKeySchema>;

export const peopleProposalForgetDispositionSchema = z
  .object({
    receiptRef: ledgerRef,
    subjectRef: ledgerRef,
  })
  .strict();
export const peopleProposalForgetDispositionSnapshotSchema = z
  .object({
    receiptRaw: z.string().nullable(),
    ownerScore: z.string().nullable(),
    subjectScore: z.string().nullable(),
  })
  .strict();

export const peopleProposalForgetPreviewSchema = z.union([
  z
    .object({
      outcome: z.literal('eligible'),
      count: z.number().int().min(1).max(32),
      revision: z.string().regex(/^sha256:[a-f0-9]{64}$/),
      proposalIds: captureCandidateIdSchema.array().min(1).max(32),
    })
    .strict(),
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
  z
    .object({
      kind: z.literal('browser_proposal'),
      proposalId: captureCandidateIdSchema,
      requestId: personForgetRequestIdSchema.refine((id) => id.length >= 46),
      expectedRevision: revision,
      confirmed,
    })
    .strict(),
  z
    .object({
      kind: z.literal('browser_person'),
      personId: personIdSchema,
      requestId: personForgetRequestIdSchema.refine((id) => id.length >= 32),
      expectedPersonRevision: revision,
      confirmed,
    })
    .strict(),
]);
export type PeopleConfirmedForgetScope = z.infer<typeof peopleConfirmedForgetScopeSchema>;

type ProposalPurgeResult =
  | { outcome: 'purged' | 'already_absent'; receipt: PersonMemoryDeletionReceipt }
  | { outcome: 'person_bound' | 'conflict' | 'stale_revision' };
type PersonPurgeResult =
  | { action: 'hard_forget_person'; outcome: 'applied' | 'replayed'; receipt: PersonMemoryDeletionReceipt }
  | {
      action: 'hard_forget_person';
      outcome:
        | 'not_available'
        | 'stale_revision'
        | 'source_unavailable'
        | 'idempotency_conflict'
        | 'mutation_unavailable';
    };

/** Native authorization binds browser confirmation before checking the receipt or taking a purge fence. */
export interface MemoryPeopleConfirmedForgetStore {
  commitConfirmedPeopleForget(
    input: Extract<PeopleConfirmedForgetScope, { kind: 'browser_proposal' }>,
  ): Promise<ProposalPurgeResult>;
  commitConfirmedPeopleForget(
    input: Extract<PeopleConfirmedForgetScope, { kind: 'browser_person' }>,
  ): Promise<PersonPurgeResult>;
}

const browserProposal = peopleConfirmedForgetScopeSchema.options[0];
const callbackProposal = z
  .object({
    kind: z.literal('callback_proposal'),
    proposalId: captureCandidateIdSchema,
    requestId: personForgetRequestIdSchema,
  })
  .strict();
export const peopleProposalForgetWriteInputSchema = z.discriminatedUnion('kind', [browserProposal, callbackProposal]);
export const peopleProposalForgetDispatchSchema = z
  .object({
    operation: z.literal('people.forget'),
    input: peopleProposalForgetWriteInputSchema,
  })
  .strict();
export type PeopleProposalForgetWriteInput = z.infer<typeof peopleProposalForgetWriteInputSchema>;

export const peopleProposalForgetWriteResultSchema = z.union([
  z.object({ outcome: z.enum(['purged', 'already_absent']), receipt: personMemoryDeletionReceiptSchema }).strict(),
  z.object({ outcome: z.enum(['person_bound', 'conflict', 'stale_revision']) }).strict(),
]);
export type PeopleProposalForgetWriteResult = z.infer<typeof peopleProposalForgetWriteResultSchema>;
const lineage = z
  .object({
    proposalId: captureCandidateIdSchema,
    raw: z.string().min(1),
    suppression: z
      .object({ raw: z.string().min(1), subjectRefs: z.string().array() })
      .strict()
      .optional(),
    deltaFingerprint: z.string().optional(),
  })
  .strict();
const deferred = z
  .object({
    receiptId: deferredPersonMemoryReceiptIdSchema,
    raw: z.string().min(1),
    dedupeHash: z.string().regex(/^[a-f0-9]{64}$/),
    proposalId: captureCandidateIdSchema.optional(),
    binding: deferredRegistryBindingSchema.optional(),
  })
  .strict();
const disposition = z
  .object({
    bindingRaw: z.string().min(1),
    lineageRef: ledgerRef,
    lineageRaw: z.string().min(1),
    decisionRef: ledgerRef,
    decisionRaw: z.string().min(1),
    subjectRef: ledgerRef,
    receiptRaw: z.string().min(1),
    score: z.string(),
  })
  .strict();
const writeRef = z.object({ proposalId: captureCandidateIdSchema, requestId: personForgetRequestIdSchema }).strict();
export const peopleProposalForgetWriteRefSchema = writeRef;
export const peopleProposalForgetBeginSchema = writeRef.extend({ rootProposalId: captureCandidateIdSchema });
export const peopleProposalForgetBeginResultSchema = z.union([
  z.object({ status: z.enum(['fenced', 'absent', 'conflict']) }).strict(),
  z.object({ status: z.literal('replayed'), receipt: personMemoryDeletionReceiptSchema }).strict(),
]);
export const peopleProposalForgetFinishSchema = peopleProposalForgetBeginSchema.extend({
  lineage: lineage.array().min(1).max(32),
  deferred: deferred.array().max(32),
  disposition: disposition.optional(),
  receipt: personMemoryDeletionReceiptSchema,
});
export type PeopleProposalForgetFinish = z.infer<typeof peopleProposalForgetFinishSchema>;

export interface MemoryPeopleProposalForgetWriteStore {
  /** Binds the exact confirmed browser request or existing callback authority, with Host time, before reads. */
  admitProposalForget(input: PeopleProposalForgetWriteInput): Promise<{ requestedAt: number } | null>;
  readProposalForgetReceipt(input: z.infer<typeof writeRef>): Promise<PersonMemoryDeletionReceipt | null>;
  reserveProposalForget(
    input: z.infer<typeof peopleProposalForgetBeginSchema>,
  ): Promise<z.infer<typeof peopleProposalForgetBeginResultSchema>>;
  /** Fixed Lua and fenced CAS; only server-derived key families for the exact admitted existing closure. */
  finishProposalForget(input: PeopleProposalForgetFinish): Promise<PeopleProposalForgetWriteResult>;
  /** Records absent receipt only if the exact starting candidate is still absent. */
  recordProposalForgetAbsence(
    input: z.infer<typeof writeRef> & { receipt: PersonMemoryDeletionReceipt },
  ): Promise<PeopleProposalForgetWriteResult>;
}
