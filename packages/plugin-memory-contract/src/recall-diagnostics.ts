import { z } from 'zod';

const days = z.number().int().min(1).max(90);
const filter = z.string().optional();
const number = z.number();
const count = z.number().int().nonnegative();

export const memoryRecallMetricsRequest = z.discriminatedUnion('operation', [
  z
    .object({
      operation: z.literal('recall.metrics'),
      input: z.object({ days, catId: filter, toolName: filter, refresh: z.boolean().optional() }).strict(),
    })
    .strict(),
  z
    .object({
      operation: z.literal('recall.metrics.cross_cat'),
      input: z.object({ days }).strict(),
    })
    .strict(),
]);
export type MemoryRecallMetricsRequest = z.infer<typeof memoryRecallMetricsRequest>;

// Preserve legacy direct-report values. The callback has its own finite-number projection.
export const memoryRecallMetricsResult = z
  .object({
    period: z.object({ fromMs: number, toMs: number, days }).strict(),
    filters: z.object({ catId: filter, toolName: filter }).strict(),
    totalEvents: count,
    core: z
      .object({
        consumedAt3: number,
        consumedMRR: number,
        reformulationRate: number,
        searchAbandonRate: number,
      })
      .strict(),
    extended: z
      .object({
        readthroughAt3: number,
        firstConsumedRankMedian: number,
        reformulationsBeforeConsumption: number,
        reformulateAfterExposure: number,
        grepFallbackRate: number,
        tokenCostPerHit: number,
        consumedAnchorNotInPoolRate: number,
        shadowConsumedMRR: number.nullable(),
        liveOnShadowSubsetMRR: number.nullable(),
      })
      .strict(),
    graph: z.object({ nonFirstSelectionRate: number, traversalCompletion: number }).strict(),
  })
  .strict();
export type MemoryRecallMetricsResult = z.infer<typeof memoryRecallMetricsResult>;

export const memoryRecallCrossCatMetricsResult = z
  .object({
    crossCatReformulationSpread: number,
    unverifiedConsumptionRate: number,
    trajectoryCount: count,
    verifiedCount: count,
  })
  .strict();
export type MemoryRecallCrossCatMetricsResult = z.infer<typeof memoryRecallCrossCatMetricsResult>;
