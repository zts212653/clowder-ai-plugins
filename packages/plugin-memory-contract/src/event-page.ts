import { z } from 'zod';
import { eventMemoryListFiltersSchema, storedEventMemorySchema } from './event.js';
import { peopleCallbackAuthoritySchema } from './people-legacy-read.js';
import { eventCorrectionProposalViewSchema } from './proposals-event.js';

const id = z.string().min(1);
const count = z.number().int().nonnegative();
const revision = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const acknowledgement = z
  .object({
    principal: peopleCallbackAuthoritySchema,
    readRequestId: z.unknown().optional(),
    requestSemantics: z.unknown(),
  })
  .strict();

export const eventViewListFiltersSchema = eventMemoryListFiltersSchema
  .extend({
    since: z.number().int().optional(),
    until: z.number().int().optional(),
    limit: z.number().int().min(1).max(200).optional(),
  })
  .strict();

export const eventPageDispatchSchema = z.discriminatedUnion('operation', [
  z
    .object({
      operation: z.literal('event.view.list'),
      input: z
        .object({
          filters: eventViewListFiltersSchema,
          callbackEnvelope: z.boolean().optional(),
          acknowledgement: acknowledgement.optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      operation: z.literal('event.view.detail'),
      input: z
        .object({
          eventId: id,
          charOffset: z.string().optional(),
          revision: z.string().optional(),
          acknowledgement: acknowledgement.optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      operation: z.literal('event.view.source'),
      input: z.object({ eventId: id, revision: z.string() }).strict(),
    })
    .strict(),
]);
export type EventPageDispatch = z.infer<typeof eventPageDispatchSchema>;

const readResponse = { readRequestId: id.optional(), usageRecorded: z.boolean().optional() };
const failure = z
  .object({
    status: z.union([z.literal(400), z.literal(401), z.literal(403), z.literal(404), z.literal(409), z.literal(503)]),
    error: z.string(),
    readRequestId: id.optional(),
  })
  .strict();
const drillDown = z
  .object({
    path: id,
    charOffset: count,
    revision,
    tool: z.literal('cat_cafe_list_events'),
    args: z.object({ eventId: id, charOffset: count, revision }).strict(),
  })
  .strict();
const snapshot = storedEventMemorySchema.extend({ revision });
const correctionProjection = {
  pendingCorrectionCount: count,
  correctionProposals: eventCorrectionProposalViewSchema.array().max(100),
};
const readRef = z.object({ kind: z.literal('message'), threadId: id, messageId: id }).strict();
const listPage = z
  .object({
    events: snapshot
      .extend({
        pendingCorrectionCount: count,
        summaryTruncated: z.literal(true).optional(),
        originalSummaryChars: count.optional(),
        drillDown: drillDown.optional(),
      })
      .strict()
      .array()
      .max(200),
    meta: z.object({ count, limit: count, offset: count, hasMore: z.boolean(), nextOffset: count.optional() }).strict(),
    ...readResponse,
  })
  .strict();
export type EventViewListPage = z.infer<typeof listPage>;
const fullDetail = snapshot.extend({ readRef, ...correctionProjection, ...readResponse }).strict();
const oversizedDetail = z
  .object({
    eventId: id,
    revision,
    status: z.enum(['active', 'retired']),
    ...correctionProjection,
    oversized: z.literal(true),
    eventChars: count,
    readRef,
    drillDown,
  })
  .strict();
const sliceDetail = z
  .object({
    revision,
    eventSlice: z.string(),
    charOffset: count,
    totalChars: count,
    nextCharOffset: count.optional(),
    readRef,
    ...readResponse,
  })
  .strict();

export const eventViewCorrectionCountsInputSchema = z.object({ eventIds: id.array().max(200) }).strict();
export const eventViewCorrectionCountsSchema = z.object({ eventId: id, count }).strict().array().max(200);
export const eventViewCorrectionListInputSchema = z.object({ eventId: id }).strict();
export const eventViewCorrectionListSchema = eventCorrectionProposalViewSchema.array().max(100);
export const eventViewSourceCoordinateSchema = z.object({ eventId: id, threadId: id, messageId: id }).strict();
const sourceView = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('ready'),
      sources: z.tuple([
        z
          .object({
            label: z.string(),
            occurredAt: z.number().finite().nullable(),
            speaker: z.string().optional(),
            canOpen: z.literal(true),
            threadId: id,
            messageId: id,
          })
          .strict(),
      ]),
    })
    .strict(),
  z.object({ status: z.literal('unavailable'), sources: z.tuple([]) }).strict(),
]);
export const eventViewSourceResultSchema = sourceView;

export const eventPageResultSchemas = {
  'event.view.list': z.union([listPage, failure]),
  'event.view.detail': z.union([fullDetail, oversizedDetail, sliceDetail, failure]),
  'event.view.source': z.union([sourceView, failure]),
} satisfies Record<EventPageDispatch['operation'], z.ZodType>;

export interface MemoryEventPageSourcePort {
  countCorrections?(
    input: z.infer<typeof eventViewCorrectionCountsInputSchema>,
  ): Promise<z.infer<typeof eventViewCorrectionCountsSchema>>;
  listCorrections?(
    input: z.infer<typeof eventViewCorrectionListInputSchema>,
  ): Promise<z.infer<typeof eventViewCorrectionListSchema>>;
  readSource?(
    input: z.infer<typeof eventViewSourceCoordinateSchema>,
  ): Promise<z.infer<typeof eventViewSourceResultSchema>>;
}
