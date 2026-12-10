import { z } from 'zod';

const line = z.number().int().min(1);
const sourceHash = z.string().regex(/^[a-f0-9]{16}$/u);
export const publishedEvidenceSourceInputSchema = z.object({
  anchor: z.string().min(1).max(1000),
  sourceHash,
  startLine: line,
  endLine: line,
  charOffset: z.number().int().nonnegative().default(0),
}).strict().refine((value) => value.endLine >= value.startLine && value.endLine - value.startLine < 400);
export const publishedEvidenceSourceDispatchSchema = z.object({
  operation: z.literal('evidence.published_source'), input: publishedEvidenceSourceInputSchema,
}).strict();
export const publishedEvidenceSourceResultSchema = z.union([
  z.object({
    sourceHash, sourceVersion: z.string(), sourcePath: z.string(), authorizationPath: z.string(), text: z.string(),
    next: z.object({ startLine: line, charOffset: z.number().int().nonnegative() }).strict().optional(),
  }).strict(),
  z.object({
    status: z.union([z.literal(400), z.literal(403), z.literal(404), z.literal(409), z.literal(503)]),
    error: z.string(), hint: z.string().optional(),
  }).strict(),
]);
