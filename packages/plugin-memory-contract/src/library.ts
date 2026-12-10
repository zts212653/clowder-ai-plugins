import { z } from 'zod';

const timestamp = z.number().finite().min(0).max(8_640_000_000_000_000);

export const diaryProjectionSchema = z.object({
  operation: z.literal('library.diary.project'),
  input: z.object({
    diary: z.object({
      diaryId: z.string().min(1),
      catId: z.string().min(1),
      localDate: z.string(),
      revision: z.number().int().positive(),
      volumeNo: z.number().int().nonnegative(),
      entryKind: z.enum(['evidence', 'souvenir']),
      traceKind: z.enum(['work', 'non_work', 'mixed']),
      writtenAt: timestamp,
      updatedAt: timestamp,
      headline: z.string(),
      bodyMarkdown: z.string(),
      summary: z.string(),
      status: z.enum(['published', 'archived']),
      sealedAt: timestamp.optional(),
    }).strict(),
  }).strict(),
}).strict();

export type DiaryProjection = z.infer<typeof diaryProjectionSchema>;
export const diaryProjectionResultSchema = z.object({ outcome: z.literal('applied') }).strict();

export const KNOWLEDGE_MARKER_STATUSES = ['captured', 'normalized', 'approved', 'rejected', 'needs_review', 'materialized', 'indexed'] as const;
export interface KnowledgeMarker {
  id: string;
  content: string;
  source: string;
  status: (typeof KNOWLEDGE_MARKER_STATUSES)[number];
  targetKind?: string;
  createdAt: string;
  sourceCollectionId?: string;
  sourceSensitivity?: string;
  targetCollectionId?: string;
  promoteReviewStatus?: string;
  secretScanFingerprint?: string;
}

const markerId = z.string().regex(/^[a-z0-9-]+$/iu);
const empty = z.object({}).strict();
export const knowledgeDispatchSchema = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('knowledge.feed'), input: empty }).strict(),
  z.object({ operation: z.literal('knowledge.stats'), input: empty }).strict(),
  z.object({ operation: z.literal('knowledge.reject'), input: z.object({ markerId }).strict() }).strict(),
  z.object({ operation: z.literal('knowledge.undo'), input: z.object({ markerId }).strict() }).strict(),
  z.object({ operation: z.literal('knowledge.approve'), input: z.object({
    markerId,
    targetPath: z.string().optional(),
    targetCollectionId: z.string().min(1).optional(),
    confirmVisibilityWidening: z.boolean().optional(),
  }).strict() }).strict(),
]);
export const knowledgeOperations = knowledgeDispatchSchema.options.map((schema) => schema.shape.operation.value);

export * from './library-read.js';
export * from './library-page-documents.js';
export * from './library-knowledge-write.js';
export * from './library-perspectives-federated.js';
export * from './library-published-source.js';
export * from './library-write.js';
