import { z } from 'zod';

const count = z.number().int().nonnegative();
const stringCounts = z.record(z.string(), count);
const phase = z.enum(['scanning', 'extracting', 'indexing', 'summarizing']);
export const projectBootstrapProgressSchema = z.object({
  phase,
  phaseIndex: count.max(3),
  totalPhases: z.literal(4),
  docsProcessed: count,
  docsTotal: count,
  elapsedMs: count,
}).strict();

export const projectBootstrapSummarySchema = z.object({
  projectName: z.string(),
  techStack: z.string().array(),
  dirStructure: z.string().array(),
  coreModules: z.string().array(),
  docsList: z.object({ path: z.string(), tier: z.enum(['authoritative', 'derived', 'soft_clue']) }).strict().array(),
  tierCoverage: stringCounts,
  kindCoverage: stringCounts,
}).strict();

const progress = projectBootstrapProgressSchema.array().max(4);
export const projectBootstrapResultSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ready'), summary: projectBootstrapSummarySchema,
    docsIndexed: count, durationMs: count, progress }).strict(),
  z.object({ status: z.literal('failed'), error: z.string(), durationMs: count, progress }).strict(),
  z.object({ status: z.literal('skipped'), durationMs: count, progress }).strict(),
]);

const runId = z.string().uuid();
const projectPath = z.string().min(1).max(4096);
export const projectBootstrapRequestSchema = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('index.project.bootstrap'), input: z.object({ runId, projectPath }).strict() }).strict(),
  z.object({ operation: z.literal('index.project.bootstrap.progress'), input: z.object({ runId }).strict() }).strict(),
]);
export const projectBootstrapProgressResultSchema = progress;
export type ProjectBootstrapRequest = z.infer<typeof projectBootstrapRequestSchema>;
export type ProjectBootstrapResult = z.infer<typeof projectBootstrapResultSchema>;
export type ProjectBootstrapProgress = z.infer<typeof projectBootstrapProgressSchema>;
export type ProjectBootstrapSummary = z.infer<typeof projectBootstrapSummarySchema>;
