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

export const verificationActionResultSchema = z.union([
  z.object({ ok: z.literal(true), previousStatus: z.string().nullable(), newStatus: z.string().nullable() }),
  governanceErrorSchema,
]);
