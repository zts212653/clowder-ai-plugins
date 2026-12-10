import { memoryCueDocumentWindowRequestSchema } from '@clowder-ai/plugin-memory-contract/cue';
import { matterReadRefSchema, messageReadRefSchema } from '@clowder-ai/plugin-memory-contract/matter';
import { z } from 'zod';

const id = z.string().min(1).max(2048);
const offset = z.number().int().nonnegative();
export const messageSourcePartSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('body') }).strict(),
  z.object({ kind: z.enum(['text', 'code', 'quote', 'comment']), blockIndex: offset }).strict(),
]);
const bounded = z.string().max(2400);
const headings = z.array(z.string().max(300)).max(6);
const selectedSourceOriginSchema = z.object({
  threadId: id,
  messageId: id,
  contentRevision: id,
  sourceDigest: z.string().regex(/^[a-f0-9]{64}$/),
  speaker: id,
  speakerLabel: bounded.optional(),
  timestamp: z.number().finite(),
  headingPath: headings,
});

/** The immutable publication digest binds this receipt to the actual message. */
const messageSourceSelectionSchema = z.object({
  v: z.literal(1),
  reason: z.string().min(1).max(1000),
  quote: z.string().min(1).max(1000),
  part: messageSourcePartSchema,
  range: z.object({ start: offset, end: offset }),
  sourceDigest: z.string().regex(/^[a-f0-9]{64}$/),
  context: z.object({
    text: bounded,
    start: offset,
    end: offset,
    quoteStart: offset,
    quoteEnd: offset,
    truncatedBefore: z.boolean(),
    truncatedAfter: z.boolean(),
  }),
  headingPath: headings,
  quotation: z
    .object({
      text: bounded,
      truncated: z.boolean(),
      origin: selectedSourceOriginSchema.optional(),
    })
    .optional(),
  comment: z.object({ text: bounded, truncated: z.boolean() }).optional(),
});

const messageAnswerSelectionSchema = z.object({
  v: z.literal(1),
  catId: id,
  requested: z.number().int().min(1).max(20),
});

const text = z.string().max(24000);
const count = z.number().int().nonnegative();
const readRefId = z.string().min(1).max(200);
const version = z.string().min(1).max(300);
const profileReadRefSchema = z
  .object({
    kind: z.literal('profile'),
    layer: z.enum(['primer', 'corpus', 'capsule']).optional(),
    expectedRevision: z
      .string()
      .regex(/^sha256:[a-f0-9]{64}$/)
      .optional(),
    requestId: readRefId.optional(),
  })
  .strict();
const cueReadRefSchema = z
  .object({
    kind: z.literal('cue'),
    handle: z.string().trim().min(1).max(2000),
    clientRequestId: readRefId.optional(),
    window: memoryCueDocumentWindowRequestSchema.optional(),
    expectedRevision: version.optional(),
  })
  .strict();
const fileReadRefSchema = z
  .object({
    kind: z.literal('file'),
    path: z.string().min(1).max(4096),
    startLine: z.number().int().min(1),
    endLine: z.number().int().min(1).optional(),
    charOffset: z.number().int().nonnegative().optional(),
    expectedRevision: version.optional(),
  })
  .strict();

/** Closed projection of existing source coordinates. Addresses never grant access. */
const memoryReadRefSchema = z.discriminatedUnion('kind', [
  messageReadRefSchema,
  matterReadRefSchema,
  profileReadRefSchema,
  cueReadRefSchema,
  fileReadRefSchema,
]);

/** The immutable legacy browser-card format, including historical selected receipts. */
export const savedSearchAnswerSchema = z.object({
  notice: z
    .object({
      summary: text,
      counts: z
        .object({
          candidates: count,
          assessed: count,
          supported: count,
          rejected: count,
          indeterminate: count,
          unassessed: count,
        })
        .optional(),
      execution: text.optional(),
      coverage: text,
      nextStep: text,
    })
    .optional(),
  searchId: id,
  query: z.string().max(2000),
  results: z
    .array(
      z.object({
        threadId: id,
        readRef: memoryReadRefSchema.optional(),
        messageId: id,
        threadTitle: text,
        speaker: id,
        speakerLabel: text.optional(),
        timestamp: z.number().finite(),
        timelineOrderAt: z.number().finite(),
        snippet: z.object({ text, start: count, end: count, source: z.enum(['body', 'attachment-text']) }),
        highlights: z.array(z.object({ start: count, end: count })).max(200),
        match: z.enum(['lexical', 'semantic', 'hybrid', 'selected']),
        matchEvidence: z
          .object({ kind: z.enum(['literal', 'lexical', 'semantic']), terms: z.array(z.string().max(2000)).max(1000) })
          .optional(),
        contentRevision: id,
        selection: messageSourceSelectionSchema.optional(),
        publiclyQuotable: z.boolean(),
        decisionSources: z
          .array(
            z.object({
              status: z.enum(['decided', 'not-adopted', 'superseded']),
              conclusion: text,
              featureId: id,
              documentPath: id,
              documentRevision: id,
              line: count,
              decidedBy: text.optional(),
              decidedAt: text.optional(),
              historical: z.boolean().optional(),
            }),
          )
          .max(200)
          .optional(),
      }),
    )
    .max(20),
  meta: z.object({
    scope: z.enum(['thread', 'global']),
    threadId: id.optional(),
    sort: z.enum(['time', 'relevance', 'selected']),
    requestedMode: z.enum(['lexical', 'semantic', 'hybrid', 'selected']),
    effectiveMode: z.enum(['lexical', 'semantic', 'hybrid', 'selected']),
    degraded: z.boolean(),
    degradeReason: text.optional(),
    partial: z.boolean(),
    hasMore: z.boolean(),
    candidateLimit: count,
    semanticCandidatesLimited: z.boolean(),
    sourceCoverage: z.literal('unknown'),
    freshness: z.literal('unknown'),
    resultKind: z.enum(['sources', 'selected-answer']).optional(),
    answerSelection: messageAnswerSelectionSchema.optional(),
    answerBinding: z
      .object({ messageId: z.string().min(1).max(2048), blockId: z.string().min(1).max(2048) })
      .optional(),
    timeWindow: z.object({ limit: count, admitted: count, complete: z.boolean() }).optional(),
    decisionIndex: z.object({ status: z.enum(['ready', 'unavailable']), revision: id.optional() }).optional(),
    qualification: z
      .object({
        status: z.enum(['complete', 'partial']),
        examined: count,
        supported: count,
        rejected: count,
        indeterminate: count,
        unassessed: count,
        batches: z
          .object({ started: count.max(2), completed: count.max(2), cancelled: count.max(2), failed: count.max(2) })
          .optional(),
      })
      .optional(),
    response: z.object({
      budgetChars: count,
      serializedChars: count,
      truncated: z.boolean(),
      continuation: z.literal('unavailable'),
    }),
  }),
});
export type SavedSearchAnswer = z.infer<typeof savedSearchAnswerSchema>;
