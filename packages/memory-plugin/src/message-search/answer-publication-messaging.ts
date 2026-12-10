import {
  type SearchAnswerPublicationBinding,
  type SearchAnswerPublicationMessage,
  searchAnswerPublicationBindingSchema,
} from '@clowder-ai/plugin-memory-contract/search';
import type { PluginMessage, PluginPublishedMessageRef, PluginRichAttachmentInput } from '@clowder-ai/plugin-sdk';
import { z } from 'zod';
import type { PublishedAnswerSources } from './answer-published-source.js';

const pluginId = 'official.memory';
const answerCard = z.object({
  id: z.string(),
  kind: z.literal('card'),
  meta: z.object({ domain: z.literal('message-search-answer'), publicationRef: z.string() }),
});

export interface AnswerPublicationMessaging extends PublishedAnswerSources {
  get(messageId: string): Promise<PluginMessage | null>;
  appendRichAttachment(input: PluginRichAttachmentInput): Promise<{ messageId: string; blockId: string } | null>;
}

export async function readPublicationMessage(
  messaging: AnswerPublicationMessaging,
  ownerUserId: string,
  reference: PluginPublishedMessageRef,
  wanted: { readonly publicationRef: string; readonly blockId: string },
): Promise<SearchAnswerPublicationMessage | null> {
  const message = await messaging.readPublished(reference);
  if (
    !message ||
    message.threadId !== reference.threadId ||
    message.userId !== ownerUserId ||
    ('messageId' in reference
      ? message.id !== reference.messageId
      : message.publication.responseInvocationId !== reference.invocationId)
  )
    return null;
  const { explicitPost, responseInvocationId, richAttachments } = message.publication;
  const attached = richAttachments?.find((row) => row.pluginId === pluginId && row.blockId === wanted.blockId);
  const binding = attached
    ? searchAnswerPublicationBindingSchema.safeParse({
        v: 1,
        publicationRef: attached.reference,
        blockId: attached.blockId,
        responseDigest: attached.referenceRevision,
        forwardedFromMessageId: attached.sourceMessageId,
      })
    : undefined;
  const hasCandidateCard = message.extra?.rich?.blocks.some((block) => {
    const value = answerCard.safeParse(block);
    return (
      value.success && value.data.id === wanted.blockId && value.data.meta.publicationRef === wanted.publicationRef
    );
  });
  return {
    id: message.id,
    threadId: message.threadId,
    ...(message.from?.kind === 'agent' ? { agentCatId: message.from.catId } : {}),
    explicitPost,
    stream: message.origin === 'stream',
    readable: true,
    hasCandidateCard: Boolean(
      hasCandidateCard || (binding?.success && binding.data.publicationRef === wanted.publicationRef),
    ),
    ...(binding?.success ? { binding: binding.data } : {}),
    ...(responseInvocationId ? { response: { invocationId: responseInvocationId, completed: true } } : {}),
  };
}

export async function attachPublicationCard(
  messaging: AnswerPublicationMessaging,
  threadId: string,
  messageId: string,
  binding: SearchAnswerPublicationBinding,
) {
  const result = await messaging.appendRichAttachment({
    threadId,
    messageId,
    reference: binding.publicationRef,
    referenceRevision: binding.responseDigest,
    ...(binding.forwardedFromMessageId ? { sourceMessageId: binding.forwardedFromMessageId } : {}),
    block: {
      kind: 'card',
      v: 1,
      id: binding.blockId,
      title: '',
      meta: { domain: 'message-search-answer', publicationRef: binding.publicationRef },
    },
  });
  return result !== null;
}
