import { z } from 'zod';

const id = z.string().min(1).max(240);
export const memoryPeopleOwnerMessageRequestSchema = z.object({
  threadId: id,
  messageId: id,
  attachmentLocator: z.object({
    surface: z.enum(['content_block', 'rich_block']),
    index: z.number().int().nonnegative().max(100),
  }).strict().optional(),
}).strict();
export type OwnerMessageSourceCoordinate = z.infer<typeof memoryPeopleOwnerMessageRequestSchema>;

const projection = z.object({
  status: z.literal('ready'),
  threadId: id,
  messageId: id,
  title: z.string().nullable(),
  occurredAt: z.number().int().nonnegative(),
  content: z.string(),
  // Retain the complete canonical attachment and original position for the stored quote-aware digest.
  quoteComments: z.array(z.object({
    contentBlockIndex: z.number().int().nonnegative(),
    attachment: z.object({ comment: z.string() }).passthrough(),
  }).strict()).readonly(),
  selectedAttachment: z.unknown().optional(),
}).strict();
export type OwnerMessageSourceProjection = z.infer<typeof projection>;

export const memoryPeopleOwnerSourceRejectionReasonSchema = z.enum([
  'thread_unavailable',
  'message_missing',
  'message_owner_mismatch',
  'message_not_owner_authored',
  'message_deleted',
  'message_not_delivered',
  'message_not_visible',
  'message_ineligible',
  'message_thread_changed',
]);
export type OwnerSourceRejectionReason = z.infer<typeof memoryPeopleOwnerSourceRejectionReasonSchema>;

export const memoryPeopleOwnerMessageResultSchema = z.discriminatedUnion('status', [
  projection,
  z.object({ status: z.literal('unavailable'), reason: memoryPeopleOwnerSourceRejectionReasonSchema }).strict(),
]);
export type OwnerMessageSourceResult = z.infer<typeof memoryPeopleOwnerMessageResultSchema>;

export const memoryPeopleProposalMessageRequestSchema = memoryPeopleOwnerMessageRequestSchema.omit({ threadId: true });
export type PeopleProposalMessageCoordinate = z.infer<typeof memoryPeopleProposalMessageRequestSchema>;
