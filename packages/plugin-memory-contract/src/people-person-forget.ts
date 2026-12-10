import { z } from 'zod';
import { personForgetRequestIdSchema, personIdSchema } from './person-memory-base.js';
import {
  interactionEventSchema,
  personClaimVersionSchema,
  personIdentitySchema,
  personMemoryDeletionReceiptSchema,
  personRelationshipSchema,
} from './person-memory.js';

export const peoplePersonForgetRefSchema = z
  .object({
    personId: personIdSchema,
    requestId: personForgetRequestIdSchema,
  })
  .strict();
const browser = peoplePersonForgetRefSchema.extend({
  kind: z.literal('browser_person'),
  requestId: personForgetRequestIdSchema.refine((id) => id.length >= 32),
  expectedPersonRevision: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  confirmed: z.literal(true),
});
const callback = peoplePersonForgetRefSchema.extend({ kind: z.literal('callback_person') });
export const peoplePersonForgetInputSchema = z.discriminatedUnion('kind', [browser, callback]);
export const peoplePersonForgetDispatchSchema = z
  .object({
    operation: z.literal('people.forget'),
    input: peoplePersonForgetInputSchema,
  })
  .strict();
export type PeoplePersonForgetInput = z.infer<typeof peoplePersonForgetInputSchema>;
const receipt = personMemoryDeletionReceiptSchema;
const snapshotId = z.string().min(1).max(256);
export const peoplePersonForgetReservationSchema = z.union([
  z.object({ status: z.enum(['fenced', 'absent', 'conflict', 'idempotency_conflict']) }).strict(),
  z.object({ status: z.literal('replayed'), receipt }).strict(),
]);
const surfaceCount = z.number().int().nonnegative();
export const peoplePersonForgetSnapshotSchema = z.union([
  z.object({ status: z.enum(['not_available', 'conflict']) }).strict(),
  z
    .object({
      status: z.literal('ready'),
      snapshotId,
      aggregate: z
        .object({
          person: personIdentitySchema,
          claims: personClaimVersionSchema.array(),
          relationships: personRelationshipSchema.array(),
          events: interactionEventSchema.array(),
        })
        .strict()
        .nullable(),
      surfaceCounts: z
        .object({
          artifacts: surfaceCount,
          aliases: surfaceCount,
          candidates: surfaceCount,
          deferredReceipts: surfaceCount,
        })
        .strict(),
    })
    .strict(),
]);
export const peoplePersonForgetFinishSchema = peoplePersonForgetRefSchema.extend({ snapshotId, receipt });
export const peoplePersonForgetAbsenceSchema = peoplePersonForgetRefSchema.extend({ receipt });
export const peoplePersonForgetCommitResultSchema = z.union([
  z.object({ status: z.enum(['purged', 'replayed']), receipt }).strict(),
  z.object({ status: z.literal('conflict') }).strict(),
]);
export const peoplePersonForgetResultSchema = z.union([
  z.object({ outcome: z.enum(['purged', 'replayed']), receipt }).strict(),
  z
    .object({ outcome: z.enum(['not_available', 'stale_revision', 'idempotency_conflict', 'mutation_unavailable']) })
    .strict(),
]);
export type PeoplePersonForgetResult = z.infer<typeof peoplePersonForgetResultSchema>;

export interface MemoryPeoplePersonForgetStore {
  /** Exact browser confirmation or authenticated callback from the Host. Never trusts an owner field supplied by a Guest. */
  admitPersonForget(input: PeoplePersonForgetInput): Promise<{ requestedAt: number } | null>;
  reservePersonForget(
    input: z.infer<typeof peoplePersonForgetRefSchema>,
  ): Promise<z.infer<typeof peoplePersonForgetReservationSchema>>;
  /** Read the aggregate and keep its exact storage closure in the current call for one fixed atomic commit. */
  readPersonForgetSnapshot(
    input: z.infer<typeof peoplePersonForgetRefSchema>,
  ): Promise<z.infer<typeof peoplePersonForgetSnapshotSchema>>;
  finishPersonForget(
    input: z.infer<typeof peoplePersonForgetFinishSchema>,
  ): Promise<z.infer<typeof peoplePersonForgetCommitResultSchema>>;
  recordPersonForgetAbsence(
    input: z.infer<typeof peoplePersonForgetAbsenceSchema>,
  ): Promise<z.infer<typeof peoplePersonForgetCommitResultSchema>>;
  releasePersonForget(input: z.infer<typeof peoplePersonForgetRefSchema>): Promise<void>;
}
