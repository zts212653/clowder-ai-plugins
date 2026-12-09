import { z } from 'zod';
import { messageSourcePartSchema } from './answer-snapshot-schema.js';

const id = z.string().min(1).max(2048);
const offset = z.number().int().nonnegative();

/** Caller supplies evidence locators, never a publisher/author/permission grant. */
export const selectedMessageSourceSchema = z
  .object({
    threadId: id,
    messageId: id,
    contentRevision: z.string().regex(/^[a-f0-9]{64}$/),
    quote: z
      .string()
      .min(1)
      .max(1000)
      .refine((value) => value.trim().length > 0),
    reason: z.string().trim().min(1).max(1000),
    part: messageSourcePartSchema.optional(),
    range: z.object({ start: offset, end: offset }).strict().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.range && (!value.part || value.range.end <= value.range.start))
      ctx.addIssue({ code: 'custom', message: 'An explicit range requires its exact source part and end > start.' });
  });
export type SelectedMessageSource = z.infer<typeof selectedMessageSourceSchema>;

export const selectedMessageSourcesSchema = z
  .array(selectedMessageSourceSchema)
  .min(1)
  .max(20)
  .superRefine((rows, ctx) => {
    const seen = new Set<string>();
    rows.forEach((row, index) => {
      const key = JSON.stringify([row.threadId, row.messageId]);
      if (seen.has(key)) ctx.addIssue({ code: 'custom', path: [index], message: 'Select each source message once.' });
      seen.add(key);
    });
  });
