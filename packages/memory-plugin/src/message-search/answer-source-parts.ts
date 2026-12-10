import type { PluginMessage } from '@clowder-ai/plugin-sdk';
import { z } from 'zod';
import { type MarkdownHeadingAncestor, markdownHeadingPath } from './answer-markdown.js';
import type { messageSourcePartSchema } from './answer-snapshot-schema.js';

const quoteAttachment = z.object({
  kind: z.literal('quote'),
  text: z.string(),
  comment: z.string().optional(),
  source: z
    .object({
      kind: z.string(),
      threadId: z.string().optional(),
      messageId: z.string().optional(),
      artifactFile: z.unknown().optional(),
    })
    .optional(),
});

export type AnswerSourcePart = {
  part: z.infer<typeof messageSourcePartSchema>;
  text: string;
  quotation?: z.infer<typeof quoteAttachment>;
};

/** Preserve the quote and the publisher's paired comment as separate rendered leaves. */
export function answerSourceParts(message: Pick<PluginMessage, 'content' | 'contentBlocks'>): AnswerSourcePart[] {
  const { content, contentBlocks: blocks } = message;
  if (!blocks?.some((block) => ['text', 'context_attachment', 'code'].includes(block.type)))
    return [{ part: { kind: 'body' }, text: content }];
  const parts = blocks.flatMap((block, blockIndex): AnswerSourcePart[] => {
    if (block.type === 'text') return [{ part: { kind: 'text', blockIndex }, text: block.text }];
    if (block.type === 'code') return [{ part: { kind: 'code', blockIndex }, text: block.code }];
    if (block.type !== 'context_attachment') return [];
    const result = quoteAttachment.safeParse(block.attachment);
    if (!result.success) return [];
    const quotation = result.data;
    return [
      ...(quotation.text ? [{ part: { kind: 'quote' as const, blockIndex }, text: quotation.text, quotation }] : []),
      ...(quotation.comment
        ? [{ part: { kind: 'comment' as const, blockIndex }, text: quotation.comment, quotation }]
        : []),
    ];
  });
  if (!blocks.some((block) => block.type === 'text')) {
    const attachments = blocks.flatMap((block) => (block.type === 'context_attachment' ? [block.attachment] : []));
    const suffix = attachments.length
      ? '<context_attachments>' +
        JSON.stringify(attachments).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e').replaceAll('&', '\\u0026') +
        '</context_attachments>'
      : '';
    const spoken = suffix && content.endsWith(suffix) ? content.slice(0, -suffix.length).trimEnd() : content;
    if (spoken.trim()) parts.unshift({ part: { kind: 'body' }, text: spoken });
  }
  return parts;
}

export function selectedMessageContext(text: string, start: number, end: number) {
  let left = Math.max(0, start - 650);
  let right = Math.min(text.length, end + 650);
  if (left > 0 && text.charCodeAt(left) >= 0xdc00 && text.charCodeAt(left) <= 0xdfff) left--;
  if (right < text.length && text.charCodeAt(right - 1) >= 0xd800 && text.charCodeAt(right - 1) <= 0xdbff) right++;
  return {
    text: text.slice(left, right),
    start: left,
    end: right,
    quoteStart: start - left,
    quoteEnd: end - left,
    truncatedBefore: left > 0,
    truncatedAfter: right < text.length,
  };
}

export function selectedMessageHeadings(parts: AnswerSourcePart[], selected: AnswerSourcePart, before: number) {
  if (selected.part.kind === 'code') return [];
  if (selected.part.kind === 'quote' || selected.part.kind === 'comment')
    return markdownHeadingPath(selected.text, before).map((heading) => heading.text);
  let path: MarkdownHeadingAncestor[] = [];
  for (const part of parts) {
    if (part.part.kind === 'body' || part.part.kind === 'text')
      path = markdownHeadingPath(part.text, part === selected ? before : part.text.length, path);
    if (part === selected) break;
  }
  return path.map((heading) => heading.text);
}
