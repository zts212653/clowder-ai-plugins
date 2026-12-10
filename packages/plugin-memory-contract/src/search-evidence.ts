import { z } from 'zod';
import { entityProvenanceSchema } from './entity-provenance.js';

import { f163FlagsSchema, salienceRerankResultSchema, salienceTaskContextSchema } from './governance.js';
import { SEARCH_DEPTHS, SEARCH_MODES, SEARCH_SCOPES } from './index.js';
import { libraryCollectionSensitivity } from './library-read.js';
import { perspectiveReadRefSchema } from './library-perspectives-federated.js';
import { publishedIndexProjectionSchema } from './proposals-taste.js';

const mode = z.enum(SEARCH_MODES);
export const evidenceSearchDispatchSchema = z
  .object({
    operation: z.literal('search.evidence'),
    input: z
      .object({
        query: z.string().min(1).max(2000),
        options: z
          .object({
            limit: z.number().int().min(1).max(20).optional(),
            scope: z.enum(SEARCH_SCOPES).optional(),
            mode: mode.optional(),
            depth: z.enum(SEARCH_DEPTHS).optional(),
            dateFrom: z.string().optional(),
            dateTo: z.string().optional(),
            contextWindow: z.number().int().min(1).max(5).optional(),
            threadId: z.string().max(500).optional(),
            dimension: z.enum(['project', 'global', 'library', 'collection', 'all']).optional(),
            collections: z.string().min(1).array().optional(),
            explain: z.boolean().optional(),
            includeExpansion: z.boolean().optional(),
            salience: salienceTaskContextSchema.optional(),
          })
          .strict(),
      })
      .strict(),
  })
  .strict();
export type EvidenceSearchDispatch = z.infer<typeof evidenceSearchDispatchSchema>;

const passage = z
  .object({
    docAnchor: z.string().optional(),
    passageId: z.string(),
    content: z.string(),
    speaker: z.string().optional(),
    createdAt: z.string().optional(),
    threadId: z.string().optional(),
    messageId: z.string().optional(),
  })
  .strict();
export const evidenceEntityMatchSchema = z
  .object({
    entityId: z.string(),
    type: z.enum(['person', 'cat', 'feature', 'concept', 'external']),
    canonicalName: z.string(),
    matchedAlias: z.string(),
    surface: z.string(),
    source: z.enum(['doc', 'passage']),
    docAnchor: z.string(),
    passageId: z.string().optional(),
    provenance: entityProvenanceSchema.array(),
    why: z.string(),
  })
  .strict();
export type EvidenceEntityMatch = z.infer<typeof evidenceEntityMatchSchema>;
const item = z
  .object({
    anchor: z.string(),
    kind: z.string(),
    status: z.string(),
    title: z.string(),
    updatedAt: z.string(),
    summary: z.string().optional(),
    keywords: z.string().array().optional(),
    sourcePath: z.string().optional(),
    sourceHash: z.string().optional(),
    authority: z.string().optional(),
    matchReason: z.string().optional(),
    entityMatches: evidenceEntityMatchSchema.array().optional(),
    retrievalScore: z.number().optional(),
    rankingFactors: z
      .object({
        bm25Score: z.number().optional(),
        consumptionPrior: z.number().optional(),
        mmrPenalty: z.number().optional(),
      })
      .strict()
      .optional(),
    passages: passage.extend({ context: passage.array().optional() }).array().optional(),
    drillDown: z
      .object({
        tool: z.string(),
        params: z.record(z.string()),
        hint: z.string(),
      })
      .strict()
      .optional(),
    readRef: perspectiveReadRefSchema.optional(),
  })
  .strict();
export type EvidenceSearchItem = z.infer<typeof item>;
const count = z.number().int().nonnegative();
const expansionTarget = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('doc'),
      sourcePath: z.string(),
      anchor: z.string().optional(),
    })
    .strict(),
  z.object({ kind: z.literal('thread'), threadId: z.string().min(1) }).strict(),
]);
const expansionMeter = z.object({ probed: count, added: count, deduped: count }).strict();
export const evidenceExpansionHintSchema = z
  .object({
    anchor: z.string(),
    title: z.string(),
    kind: z.string(),
    sourcePath: z.string().optional(),
    targetRef: expansionTarget,
    provenance: z
      .object({
        source: z.enum(['frontmatter-alias', 'source-thread', 'convention-edge']),
        via: z.string(),
        edgeStrength: z.enum(['heuristic', 'static']),
      })
      .strict(),
  })
  .strict();
export const evidenceExpansionMetaSchema = z
  .object({
    schemaVersion: z.literal(1),
    cohort: z.literal('natural_topk'),
    sourceRevision: z.literal('f332-discovery-v1'),
    eligible: z.boolean(),
    gateReason: z.enum(['eligible', 'opt_out', 'exact_thread_filter', 'no_results', 'expansion_error']),
    followupWindow: z
      .object({
        maxToolDistance: z.literal(20),
        maxWallClockMs: z.literal(300_000),
      })
      .strict(),
    attempted: z.boolean(),
    keyword: expansionMeter,
    sourceThread: expansionMeter,
    conventionEdge: z
      .object({
        attempted: z.boolean(),
        added: count,
        deduped: count,
        staleSkipped: count,
      })
      .strict(),
    presented: count,
    hints: z.object({ anchor: z.string(), targetRef: expansionTarget }).strict().array().max(9),
  })
  .strict();
export const evidenceSearchResultSchema = z
  .object({
    query: z.string(),
    results: item.array().max(20),
    sources: z.enum(['project', 'global']).array().max(2),
    collectionGroups: z
      .object({
        collectionId: z.string(),
        sensitivity: libraryCollectionSensitivity,
        status: z.enum(['ok', 'skipped', 'error']),
        durationMs: z.number().nonnegative(),
        items: item.array().max(20),
      })
      .strict()
      .array()
      .optional(),
    meta: z
      .object({
        degraded: z.boolean(),
        degradeReason: z.string().optional(),
        effectiveMode: mode.optional(),
      })
      .strict(),
    resolverVersion: z.string(),
    sourceProjection: publishedIndexProjectionSchema.optional(),
    deprecationWarnings: z.string().array().optional(),
    expansionHints: evidenceExpansionHintSchema.array().max(9).optional(),
    expansionMeta: evidenceExpansionMetaSchema.optional(),
    governance: z
      .object({
        flags: f163FlagsSchema,
        variantId: z.string(),
        boostSource: z.enum(['authority_boost', 'retrieval_rerank', 'legacy']).array(),
        injectionSources: z.string().array().optional(),
        rerank: salienceRerankResultSchema.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type EvidenceSearchResult = z.infer<typeof evidenceSearchResultSchema>;
