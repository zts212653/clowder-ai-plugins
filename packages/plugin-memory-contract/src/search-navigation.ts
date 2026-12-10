import { z } from 'zod';

const id = z.string().min(1).max(256);

export const messageNavigationReferenceSchema = z
  .object({
    threadId: id,
    messageId: id.optional(),
    contentRevision: z.string().optional(),
  })
  .strict();
export const messageNavigationReadSchema = z
  .object({
    threadId: id,
    messageId: id,
    contentRevision: z.string(),
  })
  .strict();
export type MessageNavigationRead = z.infer<typeof messageNavigationReadSchema>;

export const navigableMessageSchema = z
  .object({
    threadId: id,
    messageId: id,
    content: z.string(),
    speaker: z.string(),
    speakerLabel: z.string().optional(),
    timestamp: z.number(),
    contentRevision: z.string(),
    truncated: z.boolean(),
  })
  .strict();
export const messageNavigationAdmissionSchema = z
  .object({
    status: z.literal('available'),
    target: messageNavigationReferenceSchema,
    updated: z.boolean(),
    message: navigableMessageSchema.optional(),
    following: navigableMessageSchema.array().optional(),
  })
  .strict();
export type MessageNavigationAdmission = z.infer<typeof messageNavigationAdmissionSchema>;

const contextCount = z.number().int().min(0).max(3);

export const messageNavigationSourceInputSchema = z
  .object({
    threadId: id,
    messageId: id.optional(),
    contentRevision: z.string().min(1).max(128).optional(),
    contextCount: contextCount.optional(),
  })
  .strict()
  .refine((input) => (!input.contentRevision && input.contextCount === undefined) || !!input.messageId);
export type MessageNavigationSourceInput = z.infer<typeof messageNavigationSourceInputSchema>;

export const messageNavigationSourceDispatchSchema = z
  .object({ operation: z.literal('search.navigation_source'), input: messageNavigationSourceInputSchema })
  .strict();

export const messageNavigationSourceResultSchema = z.discriminatedUnion('status', [
  messageNavigationAdmissionSchema,
  z.object({ status: z.literal('forbidden') }).strict(),
  z.object({ status: z.literal('missing') }).strict(),
]);
export type MessageNavigationSourceResult = z.infer<typeof messageNavigationSourceResultSchema>;

export const navigationThreadInputSchema = z.object({ threadId: id }).strict();
export const navigationThreadAdmissionSchema = z.object({ status: z.enum(['allowed', 'forbidden']) }).strict();

const exactCoordinate = navigationThreadInputSchema.extend({ messageId: id });
export const navigationMessageInputSchema = exactCoordinate.extend({ includeBody: z.boolean() });
export const navigationMessageProjectionSchema = z
  .object({
    contentRevision: z.string().regex(/^[a-f0-9]{64}$/u),
    message: navigableMessageSchema.optional(),
  })
  .strict()
  .nullable();

export const navigationFollowersInputSchema = exactCoordinate.extend({ limit: contextCount });
export const navigationFollowersResultSchema = id.array().max(3);

/** Exact canonical reads bound by the Host to a single already authenticated source request. */
export interface MemoryMessageNavigationPort {
  admitNavigationThread(
    input: z.infer<typeof navigationThreadInputSchema>,
  ): Promise<z.infer<typeof navigationThreadAdmissionSchema>>;
  projectNavigationMessage(
    input: z.infer<typeof navigationMessageInputSchema>,
  ): Promise<z.infer<typeof navigationMessageProjectionSchema>>;
  listNavigationFollowers(
    input: z.infer<typeof navigationFollowersInputSchema>,
  ): Promise<z.infer<typeof navigationFollowersResultSchema>>;
}
