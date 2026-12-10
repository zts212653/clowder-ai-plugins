import { z } from 'zod';
import {
  RECALL_OPPORTUNITY_CATALOG_VERSION,
  RECALL_RESOLVER_FAMILIES,
  cueEnvelopeV1Schema,
  memoryCueDocumentWindowRequestSchema,
  recallScopeV1Schema,
} from './memory-cue.js';

export const PLUGIN_CUE_HANDLE_PREFIX = 'mchp1';

export function cueHandleIssuer(handle: string): 'plugin' | 'host' | null {
  if (handle.startsWith(PLUGIN_CUE_HANDLE_PREFIX + '.')) return 'plugin';
  return handle.startsWith('mch1.') ? 'host' : null;
}

const identifier = z.string().trim().min(1).max(500);
export const cueToolDrillCoordinateSchema = z
  .object({
    cueId: identifier,
    opportunityId: identifier,
    catalogVersion: z.literal(RECALL_OPPORTUNITY_CATALOG_VERSION),
    resolverFamily: z.enum(RECALL_RESOLVER_FAMILIES),
    resolverVersion: z.number().int().positive(),
    family: cueEnvelopeV1Schema.innerType().shape.drill.shape.family,
    anchor: identifier,
    revision: identifier,
    scope: recallScopeV1Schema,
    consumerCatId: z.string().trim().min(1).max(120).optional(),
    expiresAt: z.number().int().nonnegative().finite(),
  })
  .strict();
export type CueToolDrillCoordinate = z.infer<typeof cueToolDrillCoordinateSchema>;

export const cueToolVerifyHandleSchema = z
  .object({
    handle: z.string().trim().min(1).max(2_000),
    kind: z.enum(['presented', 'prepared']),
  })
  .strict();
export const cueToolHandleVerificationSchema = z.union([
  z.object({ ok: z.literal(true), coordinate: cueToolDrillCoordinateSchema }).strict(),
  z.object({ ok: z.literal(false), reason: z.literal('expired'), coordinate: cueToolDrillCoordinateSchema }).strict(),
  z
    .object({ ok: z.literal(false), reason: z.enum(['invalid_handle', 'scope_mismatch', 'presentation_required']) })
    .strict(),
]);
export type CueToolHandleVerification = z.infer<typeof cueToolHandleVerificationSchema>;

export const cueToolReadSourceSchema = z
  .object({
    coordinate: cueToolDrillCoordinateSchema,
    window: memoryCueDocumentWindowRequestSchema.optional(),
  })
  .strict();
export const cueToolReadResultSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ok'), payload: z.unknown() }).strict(),
  z
    .object({
      status: z.literal('not_available'),
      invalidationReason: z
        .enum(['source_corrected', 'source_forgotten', 'scope_revoked', 'superseded', 'expired'])
        .optional(),
    })
    .strict(),
]);
export const cueToolApplicationEvidenceSchema = z
  .object({
    coordinate: cueToolDrillCoordinateSchema,
    evidence: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('html_widget') }).strict(),
      z.object({ kind: z.literal('owned_seed_intent'), seedId: identifier }).strict(),
    ]),
  })
  .strict();

export const catOwnedSeedDrillPayloadSchema = z
  .object({
    seedId: z.string().trim().min(1).max(200),
    claim: z.string().trim().min(1).max(4_000),
    sourceKind: z.enum(['cue', 'originated']),
    sourceCueId: z.string().trim().min(1).max(200).optional(),
    sourceRunId: z.string().trim().min(1).max(200),
    sourceRevision: z.string().trim().min(1).max(200),
    authority: z.literal('producing_cat_private_hypothesis'),
    allowedUse: z.literal('present_loop_private_intent_or_silence'),
  })
  .strict();

export interface MemoryCueToolSourcePort {
  /** Timestamp from the authenticated route ingress, before source work. */
  requestReceivedAt(): number;
  /** Uses the Host's existing scoped issuer; the key stays with the signer. */
  issuePreparedHandle(coordinate: CueToolDrillCoordinate): string;
  /** Exact handle in the current callback. Prepared verification requires an explicit drill. */
  verifyCueHandle(input: z.infer<typeof cueToolVerifyHandleSchema>): CueToolHandleVerification;
  readCueSource(input: z.infer<typeof cueToolReadSourceSchema>): Promise<z.infer<typeof cueToolReadResultSchema>>;
  hasCueApplicationEvidence(input: z.infer<typeof cueToolApplicationEvidenceSchema>): Promise<boolean>;
  /** Returns the active generation of this prepared handle's mounted project collection. */
  readPreparationProjectGeneration?(input: { collectionId: string }): Promise<'g0' | 'g1' | null>;
}
