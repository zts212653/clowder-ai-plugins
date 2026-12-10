import { z } from 'zod';
import { type MessageSearchInput, messageSearchInputSchema } from './search.js';
import type { AnswerProducer } from './search-answer.js';

const messageId = z.string().min(1).max(2048);
const blockId = z.string().min(1).max(128);
const publicationRef = z.string().regex(/^message-search-answer:[a-f0-9]{64}$/);
const responseDigest = z.string().regex(/^[a-f0-9]{64}$/);
const responseJson = z.string().min(1).max(24_000);
const answerSource = z.object({ messageId, blockId }).strict();
const attachmentRequest = z.object({ publicationRef, source: answerSource.optional() }).strict();
export const searchAnswerPublicationBindingSchema = z
  .object({
    v: z.literal(1),
    publicationRef,
    blockId,
    responseDigest,
    forwardedFromMessageId: messageId.optional(),
  })
  .strict();
export type SearchAnswerPublicationBinding = z.infer<typeof searchAnswerPublicationBindingSchema>;

export const searchAnswerPublicationMessageSchema = z
  .object({
    id: messageId,
    threadId: messageId,
    agentCatId: z.string().min(1).optional(),
    explicitPost: z.boolean(),
    stream: z.boolean(),
    readable: z.boolean(),
    hasCandidateCard: z.boolean(),
    binding: searchAnswerPublicationBindingSchema.optional(),
    response: z
      .object({ invocationId: z.string().min(1), completed: z.boolean() })
      .strict()
      .optional(),
  })
  .strict();
export type SearchAnswerPublicationMessage = z.infer<typeof searchAnswerPublicationMessageSchema>;

type PublicationCaller = { ownerUserId: string; producer: AnswerProducer; threadId: string; signal?: AbortSignal };
export type SearchAnswerPublicationScope =
  | (PublicationCaller & {
      kind: 'prepare';
      input: MessageSearchInput;
      operationId: string;
      acceptedUseRef?: string;
      selections?: readonly unknown[];
    })
  | (PublicationCaller & {
      kind: 'prepare_post';
      request: z.infer<typeof attachmentRequest>;
      existingMessageId?: string;
    })
  | (PublicationCaller & { kind: 'publish_post'; request: z.infer<typeof attachmentRequest>; messageId: string })
  | (PublicationCaller & { kind: 'publish_response'; messageId: string })
  | { kind: 'recover' };

export const searchAnswerPublicationFailureSchema = z
  .object({
    kind: z.literal('failure'),
    error: z.enum([
      'selection_invalid',
      'accepted_use_required',
      'access_denied',
      'operation_conflict',
      'invocation_conflict',
      'timeout',
      'unavailable',
    ]),
    message: z.string().optional(),
    statusCode: z.number().int().min(400).max(599).optional(),
  })
  .strict();
export type SearchAnswerPublicationFailure = z.infer<typeof searchAnswerPublicationFailureSchema>;
const projection = {
  responseJson,
  changedSources: z.number().int().min(0),
  decisionUpdated: z.boolean(),
};
const nativeProjection = z.object({ kind: z.literal('projection'), ...projection }).strict();
export const searchAnswerPublicationProjectionSchema = z.union([
  nativeProjection,
  searchAnswerPublicationFailureSchema,
]);
export type SearchAnswerPublicationProjection = z.infer<typeof nativeProjection>;

const searchAnswerPublicationInputSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('prepare'),
      input: z.lazy(() => messageSearchInputSchema),
      operationId: z.string().min(1).max(200),
      acceptedUseRef: messageId.optional(),
      selections: z.array(z.unknown()).min(1).max(20).optional(),
    })
    .strict(),
  z
    .object({ kind: z.literal('prepare_post'), request: attachmentRequest, existingMessageId: messageId.optional() })
    .strict(),
  z.object({ kind: z.literal('publish_post'), request: attachmentRequest, messageId }).strict(),
  z.object({ kind: z.literal('publish_response'), messageId }).strict(),
]);

export const searchAnswerPublicationDispatchSchema = z
  .object({
    operation: z.literal('search.answer.publication'),
    input: searchAnswerPublicationInputSchema,
  })
  .strict();
export type SearchAnswerPublicationDispatch = z.infer<typeof searchAnswerPublicationDispatchSchema>;

export const searchAnswerPublicationResultSchema = z.union([
  searchAnswerPublicationFailureSchema,
  z.object({ kind: z.literal('draft'), status: z.enum(['pending', 'failed', 'unavailable']), publicationRef }).strict(),
  z
    .object({
      kind: z.literal('draft'),
      status: z.enum(['prepared', 'published']),
      publicationRef,
      searchId: z.string().min(1),
      ...projection,
      readRefs: z
        .object({
          kind: z.literal('message'),
          threadId: messageId,
          messageId,
          expectedRevision: z.string().min(1),
        })
        .strict()
        .array(),
    })
    .strict(),
  z.object({ kind: z.literal('post_plan'), binding: searchAnswerPublicationBindingSchema.nullable() }).strict(),
  z.object({ kind: z.literal('attachment'), attached: z.boolean() }).strict(),
  z
    .object({
      kind: z.literal('recovery'),
      scanned: z.number().int().nonnegative(),
      deferred: z.number().int().nonnegative(),
      hasMore: z.boolean(),
    })
    .strict(),
]);
export type SearchAnswerPublicationResult = z.infer<typeof searchAnswerPublicationResultSchema>;

type Destination = { ownerUserId: string; threadId: string };
type Snapshot = { ownerUserId: string; publicationRef: string; responseJson: string };
type ProjectionResult = SearchAnswerPublicationProjection | SearchAnswerPublicationFailure;
export interface MemorySearchAnswerPublicationPort {
  /** Only Host-issued callback, original response, and startup operations. */
  dispatchScope(): Promise<SearchAnswerPublicationScope>;
  checkDestination(input: Destination): Promise<boolean>;
  /** Selects exact current quotations and checks the accepted cloud return grant, when present. */
  prepareSelectedAnswer(): Promise<ProjectionResult>;
  projectAnswerSnapshot(input: Snapshot & { purpose: 'draft' | 'bind' }): Promise<ProjectionResult>;
  /** Minimal proof from the original message store with the exact card coordinate. */
  readAnswerMessage(
    input: Destination & {
      publicationRef: string;
      blockId: string;
      target: { kind: 'message'; id: string } | { kind: 'response'; invocationId: string };
    },
  ): Promise<SearchAnswerPublicationMessage | null>;
  proveForwardedAnswer(
    input: Snapshot & {
      source: z.infer<typeof answerSource>;
      targetThreadId: string;
      boundMessageId: string;
      boundBlockId: string;
      responseDigest: string;
    },
  ): Promise<boolean>;
  /** Mutates only the original accepted message using the existing Host binding CAS. */
  attachAnswerMessage(
    input: Destination & {
      catId: string;
      messageId: string;
      binding: SearchAnswerPublicationBinding;
    },
  ): Promise<boolean>;
}
