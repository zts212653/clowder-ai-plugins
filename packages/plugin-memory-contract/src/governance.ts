import { z } from 'zod';

const empty = z.object({}).strict();
const anchor = z.string().min(1);

export const governanceDispatchSchema = z.discriminatedUnion('operation', [
  z.object({
    operation: z.literal('f163.promote'),
    input: z.object({
      anchor,
      targetAuthority: z.enum(['observed', 'candidate', 'validated', 'constitutional']),
      reason: z.string().min(1),
    }).strict(),
  }).strict(),
  z.object({
    operation: z.literal('f163.compress.scan'),
    input: z.object({ threshold: z.number().min(0).max(1).optional(), kinds: z.string().array().optional() }).strict(),
  }).strict(),
  z.object({
    operation: z.literal('f163.compress.apply'),
    input: z.object({
      sourceAnchors: anchor.array().min(2),
      summaryTitle: z.string().min(1),
      summarySummary: z.string().min(1),
      rationale: z.string().min(1),
    }).strict(),
  }).strict(),
  z.object({
    operation: z.literal('f163.expand'),
    input: z.object({ anchor }).strict(),
  }).strict(),
  z.object({
    operation: z.literal('f163.flag_review'),
    input: z.object({ anchor, reason: z.string().min(1) }).strict(),
  }).strict(),
  z.object({
    operation: z.literal('f163.contradictions.check'),
    input: z.object({ title: z.string().min(1), summary: z.string().optional(), kind: z.string().min(1) }).strict(),
  }).strict(),
  z.object({ operation: z.literal('f163.review_queue'), input: empty }).strict(),
  z.object({ operation: z.literal('f163.health_report'), input: empty }).strict(),
  z.object({ operation: z.literal('f163.maintenance'), input: empty }).strict(),
  z.object({ operation: z.literal('f163.orphan_edges.dry_run'), input: empty }).strict(),
  z.object({
    operation: z.literal('f163.orphan_edges.apply'),
    input: z.object({ confirm: z.literal(true) }).strict(),
  }).strict(),
  z.object({
    operation: z.literal('f163.verification.action'),
    input: z.object({
      anchor,
      action: z.enum(['confirm', 'mark_stale', 'escalate', 'dismiss_review']),
      actor: z.string().min(1).optional(),
    }).strict(),
  }).strict(),
]);

export type GovernanceDispatchInput = z.infer<typeof governanceDispatchSchema>;
export const governanceOperations = governanceDispatchSchema.options.map((schema) => schema.shape.operation.value);

export const governanceErrorSchema = z.object({
  status: z.union([z.literal(400), z.literal(403), z.literal(404), z.literal(422), z.literal(503)]),
  error: z.string(),
}).strict();

const count = z.number().int().nonnegative();
export const healthReportSchema = z.object({
  totalDocs: count,
  byKind: z.record(count),
  byAuthority: z.record(count),
  contradictions: z.object({ total: count, unresolved: count }),
  staleReview: z.object({ warning: count, overdue: count }),
  unverified: count,
  backstopRatio: z.number(),
  compressionRatio: z.number(),
  generatedAt: z.string(),
}).passthrough();
export type HealthReport = z.infer<typeof healthReportSchema>;

export const memoryMaintenanceResultSchema = z.union([
  z.object({
    checks: z.object({
      key: z.enum(['constitutional', 'contradictions', 'overdue', 'unverified', 'stale', 'orphan']),
      label: z.string(), count,
    }).strict().array().length(6),
    pendingChecks: count.max(6), passedChecks: count.max(6), generatedAt: z.string(),
  }).strict(),
  governanceErrorSchema,
]);

export const distillationDispatchSchema = z.discriminatedUnion('operation', [
  z.object({
    operation: z.literal('distillation.mark_generalizable'),
    input: z.object({ anchor, generalizable: z.boolean() }).strict(),
  }).strict(),
  z.object({
    operation: z.literal('distillation.nominate'),
    input: z.object({ anchor, projectPath: z.string().min(1), personNames: z.string().min(1).array().optional() }).strict(),
  }).strict(),
  z.object({
    operation: z.literal('distillation.review'),
    input: z.object({ id: z.string().uuid(), decision: z.enum(['approve', 'reject']), reviewerId: z.string().min(1).optional() }).strict(),
  }).strict(),
  z.object({ operation: z.literal('distillation.candidates'), input: empty }).strict(),
]);
export type DistillationDispatchInput = z.infer<typeof distillationDispatchSchema>;
export const distillationOperations = distillationDispatchSchema.options.map((schema) => schema.shape.operation.value);

export const verificationActionResultSchema = z.union([
  z.object({ ok: z.literal(true), previousStatus: z.string().nullable(), newStatus: z.string().nullable() }),
  governanceErrorSchema,
]);

export const reflectDispatchSchema = z.object({
  operation: z.literal('memory.reflect'),
  input: z.object({ query: z.string().trim().min(1) }).strict(),
}).strict();
export const reflectResultSchema = z.object({
  reflection: z.string(),
  degraded: z.boolean(),
  degradeReason: z.string().optional(),
  dispositionMode: z.enum(['off', 'template_only']),
}).strict();

export const perspectiveRunSchema = z.object({
  operation: z.literal('perspectives.run'),
  input: z.object({ featureId: z.string().min(1), slug: z.string().min(1), actorCatId: z.string().min(1).optional() }).strict(),
}).strict();

export const tasteObservatoryDispatchSchema = z.object({
  operation: z.literal('taste.observatory'),
  input: z.object({ includePrivate: z.boolean().optional(), includeDimensionHints: z.boolean().optional() }).strict(),
}).strict();

export type RecallInvocationOwner = { kind: 'owned'; threadId: string } | { kind: 'foreign' } | { kind: 'unverified' };

const tasteCueCountsSchema = z.object({
  presented: count,
  drilled: count,
  applied: count,
  dismissed: count,
}).strict();
const tasteCueLatestSchema = z.object({
  threadId: z.string(),
  invocationId: z.string(),
  presentedAt: count,
  outcome: z.enum(['applied', 'dismissed', 'drilled', 'presented_unreported', 'invalidated']),
}).strict().nullable();

export const tasteObservatoryResultSchema = z.object({
  entries: z.object({
    sourcePath: z.string(),
    visibility: z.enum(['public', 'private']),
    dimension: z.string().nullable(),
    namedDelivery: z.object({
      trigger: z.enum(['eli5', 'f315_review']),
      counts: tasteCueCountsSchema,
      latest: tasteCueLatestSchema,
    }).strict().nullable(),
    dimensionHint: z.object({ attribution: z.literal('constellation_only'), dimension: z.string() }).strict().nullable(),
    search: z.object({
      hits: count,
      opened: count,
      unverified: count,
      latest: z.object({ threadId: z.string(), recalledAt: count, opened: z.boolean() }).strict().nullable(),
    }).strict().nullable(),
  }).strict().array(),
  constellations: z.object({
    dimension: z.string(),
    attribution: z.literal('shared_hint'),
    hints: tasteCueCountsSchema,
    latest: tasteCueLatestSchema,
  }).strict().array(),
  dimensionHints: tasteCueCountsSchema.optional(),
  coverage: z.object({
    scope: z.literal('verified_invocations_and_owner_threads'),
    totalUnverified: count,
    sharedUnknownPolicy: z.literal('excluded'),
  }).strict(),
}).strict();
export type TasteObservatorySnapshot = z.infer<typeof tasteObservatoryResultSchema>;
export * from './governance-query-replay.js';
