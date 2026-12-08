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
