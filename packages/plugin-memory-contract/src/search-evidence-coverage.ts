import { z } from 'zod';
import { perspectiveReadRefSchema } from './library-perspectives-federated.js';

const scope = z.enum(['docs', 'threads']);
const source = z.enum(['docs', 'threads', 'convention-graph']);
const mode = z.enum(['lexical', 'semantic', 'hybrid']);
const count = z.number().int().nonnegative();
const options = z
  .object({
    scope: z.enum(['docs', 'threads', 'all']).default('all'),
    mode: mode.default('hybrid'),
    limit: z.number().int().min(1).max(20).default(5),
    offset: z.number().int().min(0).max(49).default(0),
  })
  .strict();

export const evidenceCoverageDispatchSchema = z
  .object({
    operation: z.literal('search.evidence_coverage'),
    input: z.object({ query: z.string().min(1).max(2000), options }).strict(),
  })
  .strict();
export type EvidenceCoverageDispatch = z.infer<typeof evidenceCoverageDispatchSchema>;

const bySource = z.object({ count, cap: count }).strict();
const matrixItem = z
  .object({
    anchor: z.string(),
    title: z.string(),
    kind: z.string(),
    source,
    matchType: z.enum(['direct', 'alias', 'source-thread', 'convention']),
    retrievalScore: z.number().optional(),
    expansionProvenance: z
      .object({
        source: z.enum(['frontmatter-alias', 'source-thread', 'convention-edge']),
        via: z.string(),
        edgeStrength: z.enum(['static', 'heuristic']),
      })
      .strict()
      .optional(),
    sourcePath: z.string().optional(),
    readRef: perspectiveReadRefSchema.optional(),
    drillDown: z
      .object({
        tool: z.string(),
        params: z.record(z.string()),
        hint: z.string(),
      })
      .strict()
      .optional(),
    representation: z.literal('oversize-placeholder').optional(),
    identityDigest: z.string().optional(),
    drillUnavailable: z
      .object({
        code: z.enum(['source-reference-unavailable', 'drill-exceeds-placeholder-budget']),
      })
      .strict()
      .optional(),
  })
  .strict();

export const evidenceCoverageResultSchema = z
  .object({
    query: z.string(),
    totalHits: count,
    bySource: z.object({ docs: bySource, threads: bySource, conventionGraph: bySource }).strict(),
    matrix: matrixItem.array().max(20),
    gaps: z.string().array(),
    degraded: z.object({ source, reason: z.string() }).strict().array().optional(),
    contract: z
      .object({
        requested: options,
        executed: z.object({ scopes: scope.array().max(2), mode, limit: count }).strict(),
        latency: z
          .object({
            budgetMs: count,
            elapsedMs: count,
            timedOut: z.boolean(),
            eventLoopLagMaxMs: z.number().nonnegative(),
            abortPropagated: z.boolean(),
          })
          .strict(),
        response: z
          .object({
            budgetChars: z.literal(24_000),
            serializedChars: count,
            truncated: z.boolean(),
            omittedItems: count,
            oversizeItems: count,
            hasMore: z.boolean(),
            drillDown: z
              .object({
                tool: z.literal('cat_cafe_search_evidence'),
                params: z.record(z.string()),
              })
              .strict()
              .optional(),
          })
          .strict(),
      })
      .strict(),
  })
  .strict();
export type EvidenceCoverageResult = z.infer<typeof evidenceCoverageResultSchema>;
