import { z } from 'zod';
import { peopleOwnerActionInputSchema } from './people-operations.js';
import { timestampSchema } from './person-memory-base.js';
import { interactionEventSchema, ownerMemoryActionEvidenceSchema, personClaimVersionSchema } from './person-memory.js';

const actions = ['correct_claim', 'retire_claim', 'amend_event'] as const;
const action = z.enum(actions);
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const raw = z.string().min(1);
type OwnerCommand = z.infer<typeof peopleOwnerActionInputSchema>;
export type BrowserOwnerActionCommand = Extract<OwnerCommand, { action: (typeof actions)[number] }>;

export const peopleBrowserOwnerActionScopeSchema = z
  .object({
    operation: z.literal('people.owner.action'),
    input: peopleOwnerActionInputSchema.refine(
      (input): input is BrowserOwnerActionCommand =>
        input.action === 'correct_claim' || input.action === 'retire_claim' || input.action === 'amend_event',
    ),
  })
  .strict();

export const peopleBrowserOwnerActionReceiptSchema = z
  .object({
    v: z.literal(1),
    ownerUserId: z.string().min(1).max(200),
    requestId: z.string().min(1).max(200),
    requestDigest: digest,
    action,
    itemId: z.string().min(1).max(200),
    revision: digest,
    completedAt: timestampSchema,
  })
  .strict();

export const peopleBrowserOwnerActionReplayRequestSchema = z
  .object({
    scope: peopleBrowserOwnerActionScopeSchema,
    requestDigest: digest,
  })
  .strict();
export const peopleBrowserOwnerActionReplayResultSchema = z.union([
  z.object({ outcome: z.enum(['none', 'idempotency_conflict']) }).strict(),
  z.object({ outcome: z.literal('replayed'), receipt: peopleBrowserOwnerActionReceiptSchema }).strict(),
]);
export const peopleBrowserOwnerActionTargetSchema = z
  .discriminatedUnion('kind', [
    z.object({ kind: z.literal('claim'), raw }).strict(),
    z.object({ kind: z.literal('event'), raw, relationshipRaw: raw }).strict(),
  ])
  .nullable();
export const peopleBrowserOwnerActionEvidenceRequestSchema = peopleBrowserOwnerActionReplayRequestSchema.extend({
  targetRaw: raw,
  sourceState: z.enum(['live', 'unavailable_erasure_only']),
});
export const peopleBrowserOwnerActionEvidenceResultSchema = z.union([
  ownerMemoryActionEvidenceSchema,
  z.object({ error: z.enum(['not_available', 'stale_revision', 'mutation_unavailable']) }).strict(),
]);
export const peopleBrowserOwnerActionCommitSchema = peopleBrowserOwnerActionReplayRequestSchema.extend({
  evidenceDigest: digest,
  target: z.discriminatedUnion('kind', [
    z
      .object({
        kind: z.literal('claim'),
        expectedRaw: raw,
        successor: personClaimVersionSchema,
        superseded: personClaimVersionSchema.nullable(),
      })
      .strict(),
    z
      .object({
        kind: z.literal('event'),
        expectedRaw: raw,
        expectedRelationshipRaw: raw,
        successor: interactionEventSchema,
        superseded: interactionEventSchema,
      })
      .strict(),
  ]),
  receipt: peopleBrowserOwnerActionReceiptSchema,
});
export const peopleBrowserOwnerActionCommitResultSchema = z.union([
  z.object({ outcome: z.enum(['applied', 'replayed']), receipt: peopleBrowserOwnerActionReceiptSchema }).strict(),
  z
    .object({ outcome: z.enum(['not_available', 'stale_revision', 'idempotency_conflict', 'mutation_unavailable']) })
    .strict(),
]);

export type PeopleBrowserOwnerActionScope = z.infer<typeof peopleBrowserOwnerActionScopeSchema>;
export type PeopleBrowserOwnerActionReceipt = z.infer<typeof peopleBrowserOwnerActionReceiptSchema>;
export type PeopleBrowserOwnerActionTarget = z.infer<typeof peopleBrowserOwnerActionTargetSchema>;
export type PeopleBrowserOwnerActionCommit = z.infer<typeof peopleBrowserOwnerActionCommitSchema>;

export interface MemoryPeopleBrowserOwnerActionStore {
  /** Exact HTTP-owner grant. Legacy receipts keep their existing request-id namespace. */
  readBrowserOwnerActionReplay(
    input: z.infer<typeof peopleBrowserOwnerActionReplayRequestSchema>,
  ): Promise<z.infer<typeof peopleBrowserOwnerActionReplayResultSchema>>;
  readBrowserOwnerActionTarget(scope: PeopleBrowserOwnerActionScope): Promise<PeopleBrowserOwnerActionTarget>;
  /** Bind a verified original snapshot to Host-owned session evidence without transferring credentials. */
  issueBrowserOwnerActionEvidence(
    input: z.infer<typeof peopleBrowserOwnerActionEvidenceRequestSchema>,
  ): Promise<z.infer<typeof peopleBrowserOwnerActionEvidenceResultSchema>>;
  /** Execute only the named action and preserve the original atomic receipt, pointer and invalidation fences. */
  commitBrowserOwnerAction(
    input: PeopleBrowserOwnerActionCommit,
  ): Promise<z.infer<typeof peopleBrowserOwnerActionCommitResultSchema>>;
}
