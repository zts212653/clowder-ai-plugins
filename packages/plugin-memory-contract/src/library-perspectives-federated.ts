import { z } from 'zod';
import { matterReadRefSchema, messageReadRefSchema } from './matter.js';
import { memoryCueDocumentWindowRequestSchema } from './memory-cue.js';

const readId = z.string().min(1).max(200);
const readRevision = z.string().min(1).max(300);
const fileReadRef = z.object({
  kind: z.literal('file'),
  path: z.string().min(1).max(4096),
  startLine: z.number().int().min(1),
  endLine: z.number().int().min(1).optional(),
  charOffset: z.number().int().nonnegative().optional(),
  expectedRevision: readRevision.optional(),
}).strict();
const profileReadRef = z.object({
  kind: z.literal('profile'),
  layer: z.enum(['primer', 'corpus', 'capsule']).optional(),
  expectedRevision: z.string().regex(/^sha256:[a-f0-9]{64}$/).optional(),
  requestId: readId.optional(),
}).strict();
const cueReadRef = z.object({
  kind: z.literal('cue'),
  handle: z.string().trim().min(1).max(2000),
  clientRequestId: readId.optional(),
  window: memoryCueDocumentWindowRequestSchema.optional(),
  expectedRevision: readRevision.optional(),
}).strict();

export const perspectiveReadRefSchema = z.discriminatedUnion('kind', [
  messageReadRefSchema, matterReadRefSchema, profileReadRef, cueReadRef, fileReadRef,
]);
export type PerspectiveReadRef = z.infer<typeof perspectiveReadRefSchema>;

const mode = z.enum(['lexical', 'semantic', 'hybrid']);
const planId = z.string().min(1);
const anchor = z.string().min(1);
export const perspectiveSearchInputSchema = z.object({
  planId,
  query: z.string().min(1),
  options: z.object({
    scope: z.enum(['docs', 'memory', 'threads', 'sessions', 'all']).optional(),
    mode: mode.optional(),
    depth: z.enum(['summary', 'raw']).optional(),
    limit: z.number().int().min(1).max(20).optional(),
    dimension: z.enum(['project', 'global', 'all', 'library', 'collection']).optional(),
    collections: z.string().min(1).array().optional(),
    explain: z.boolean().optional(),
  }).strict(),
}).strict();

export const perspectiveSearchResultSchema = z.object({
  items: z.object({
    anchor,
    title: z.string(),
    summary: z.string().optional(),
    sourcePath: z.string().optional(),
    drillDown: z.object({ tool: z.string(), params: z.record(z.unknown()), hint: z.string() }).strict().optional(),
    readRef: perspectiveReadRefSchema.optional(),
  }).strict().array().max(20),
  meta: z.object({
    degraded: z.boolean(),
    degradeReason: z.string().optional(),
    effectiveMode: mode.optional(),
  }).strict(),
}).strict();

export const perspectiveGraphInputSchema = z.object({ planId, anchor }).strict();
const graphAnchor = {
  anchor,
  sourcePath: z.string().optional(),
  collectionId: z.string().optional(),
  readRef: perspectiveReadRefSchema.optional(),
};
export const perspectiveGraphResultSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('graph'), ...graphAnchor }).strict(),
  z.object({
    status: z.literal('candidates'),
    candidates: z.object({ ...graphAnchor, title: z.string().optional() }).strict().array().max(8),
  }).strict(),
  z.object({ status: z.literal('no_match') }).strict(),
]);

export type PerspectiveSearchInput = z.infer<typeof perspectiveSearchInputSchema>;
export type PerspectiveSearchResult = z.infer<typeof perspectiveSearchResultSchema>;
export type PerspectiveGraphInput = z.infer<typeof perspectiveGraphInputSchema>;
export type PerspectiveGraphResult = z.infer<typeof perspectiveGraphResultSchema>;

/** Returns the active plan's authorized public/internal baseline federation, never source bodies outside it. */
export interface PerspectiveFederatedSourcePort {
  searchPerspective(input: PerspectiveSearchInput): Promise<PerspectiveSearchResult>;
  resolvePerspectiveGraph?(input: PerspectiveGraphInput): Promise<PerspectiveGraphResult>;
}
