import { z } from 'zod';
import { boundedString, timestampSchema } from './person-memory-base.js';
import { writeOpportunityLineageV1Schema } from './proactive-memory-deferred-receipt.js';

const hashRevision = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const lineage = writeOpportunityLineageV1Schema.shape;
export const asrTranscriptSourceCoordinateV1Schema = z
  .object({
    kind: z.literal('asr_transcript_segment'),
    artifactId: boundedString(240),
    sourceHandle: boundedString(1_000),
    sourceRevision: hashRevision,
    segment: z
      .object({
        unit: z.literal('utf8_byte'),
        start: z.number().int().nonnegative(),
        end: z.number().int().positive(),
      })
      .strict(),
    speaker: z
      .object({
        externalSpeakerId: boundedString(160),
        label: boundedString(160),
        attributionRevision: hashRevision,
        attributionCeiling: z.enum(['unattributed', 'machine_diarized', 'owner_confirmed_mapping']),
      })
      .strict(),
  })
  .strict()
  .refine(({ segment }) => segment.end > segment.start, {
    path: ['segment', 'end'],
    message: 'segment end must be greater than start',
  });

export const asrPersonMemoryWriteOpportunityV1Schema = writeOpportunityLineageV1Schema
  .extend({
    v: z.literal(1),
    producer: z.literal('meeting_artifact'),
    consumer: z.object({ kind: z.literal('cat'), catId: boundedString(160) }).strict(),
    scope: z.object({ ownerUserId: boundedString(160), threadId: boundedString(160) }).strict(),
    observedAt: timestampSchema,
    eligibleAt: timestampSchema,
    expiresAt: timestampSchema,
    sourceCoordinates: asrTranscriptSourceCoordinateV1Schema.array().min(1).max(8),
    epistemicCeiling: z.literal('mechanical_observation'),
    destination: z
      .object({
        lane: z.literal('person_memory'),
        proposalContract: z.literal('F276.CaptureCandidate.v1'),
      })
      .strict(),
    rearmPredicate: z.literal('next_eligible_owner_context_after_defer'),
  })
  .superRefine((value, ctx) => {
    if (value.eligibleAt < value.observedAt) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['eligibleAt'], message: 'eligibleAt precedes observation' });
    }
    if (value.expiresAt <= value.eligibleAt) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['expiresAt'], message: 'expiry must follow eligibility' });
    }
    if (new Set(value.sourceCoordinates.map(({ sourceRevision }) => sourceRevision)).size !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['sourceCoordinates'],
        message: 'one opportunity generation must bind one source revision',
      });
    }
  });

export const asrPersonMemoryDynamicSceneEntryV1Schema = z
  .object({
    v: z.literal(1),
    kind: z.literal('memory_write_opportunity'),
    surface: z.literal('dynamic_context'),
    opportunity: asrPersonMemoryWriteOpportunityV1Schema,
  })
  .strict();

export type AsrPersonMemoryDynamicSceneEntryV1 = z.infer<typeof asrPersonMemoryDynamicSceneEntryV1Schema>;

const ref = z.string().min(1);
const uniqueRefs = ref.array().refine((refs) => new Set(refs).size === refs.length);
export const asrPersonMemoryPresentationReferenceSchema = z.object({ attemptRef: ref }).strict();

export const boundAsrPersonMemorySceneWithRefSchema = z
  .object({
    slotRef: ref,
    scene: z.unknown(),
    source: z
      .object({
        kind: z.literal('message'),
        threadId: ref,
        presentationThreadId: ref.optional(),
        sourceMessageId: ref,
        authorUserId: ref,
        authorRole: z.literal('owner'),
        visibility: z.literal('verified_live_owner_message'),
      })
      .strict(),
  })
  .strict();
export type BoundAsrPersonMemorySceneWithRef = z.infer<typeof boundAsrPersonMemorySceneWithRefSchema>;

const preparation = z
  .object({
    now: timestampSchema,
    presentationSupported: z.boolean(),
    candidates: boundAsrPersonMemorySceneWithRefSchema.array(),
    terminalLineages: z
      .object({
        dedupeLineage: lineage.dedupeLineage,
        invalidatedReason: z.enum(['source_corrected', 'source_forgotten', 'scope_revoked', 'superseded']).optional(),
        terminalGenerations: lineage.generation.array(),
      })
      .strict()
      .array(),
  })
  .strict();
export const asrPersonMemoryPresentationPreparationSchema = z.discriminatedUnion('status', [
  preparation.extend({ status: z.literal('ready') }),
  preparation.extend({ status: z.literal('unavailable') }),
  z.object({ status: z.literal('terminal_read_failed') }).strict(),
]);

export const asrPersonMemoryPresentationSettlementSchema = z
  .object({
    deliveredRefs: uniqueRefs,
    generationId: hashRevision,
    evidenceRef: z.string().startsWith('context-delivery:'),
    continuityDispositionRef: ref,
    occurredAt: timestampSchema,
  })
  .strict()
  .nullable();
export const asrPersonMemoryPresentationCommitSchema = asrPersonMemoryPresentationReferenceSchema.extend({
  generationId: hashRevision,
  slotRefs: uniqueRefs,
});
export const asrPersonMemoryPresentationCommitResultSchema = z.object({ settledRefs: uniqueRefs }).strict();

type PresentationReference = z.infer<typeof asrPersonMemoryPresentationReferenceSchema>;

export interface MemoryAsrPersonMemoryPresentationPort {
  /** The current lifecycle grant pins each opaque ref to an exact verified owner-message scene. */
  readPreparation(input: PresentationReference): Promise<z.infer<typeof asrPersonMemoryPresentationPreparationSchema>>;
  /** Only the actual Host delivery observation can authorize this settlement. */
  readSettlement(input: PresentationReference): Promise<z.infer<typeof asrPersonMemoryPresentationSettlementSchema>>;
  commitDelivered(
    input: z.infer<typeof asrPersonMemoryPresentationCommitSchema>,
  ): Promise<z.infer<typeof asrPersonMemoryPresentationCommitResultSchema>>;
}
