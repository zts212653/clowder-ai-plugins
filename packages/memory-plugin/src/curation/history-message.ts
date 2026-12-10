import type { CurationMessageFrame } from '@clowder-ai/plugin-memory-contract/curation';
import type { PluginMessage, PluginMessageContent } from '@clowder-ai/plugin-sdk';
import { z } from 'zod';

const optionalText = z.string().optional();
const label = z.string();
const quoteSource = z.discriminatedUnion('kind', [
  z.object({ kind: z.enum(['message', 'cli_output']), threadId: label, messageId: label }),
  z.object({ kind: z.literal('workspace_file'), path: label }),
  z.object({
    kind: z.literal('collective_message'),
    serviceInstanceId: label,
    collectiveId: label,
    channelId: label,
    eventId: label,
  }),
]);
const attachment = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('quote'), text: label, comment: optionalText, source: quoteSource }),
  z.object({
    kind: z.literal('asset'),
    name: label,
    indexedVersionRef: label,
    work: z.object({ reference: z.object({ contentRef: label, ownerRevision: z.union([label, z.number()]) }) }),
  }),
  z.object({ kind: z.literal('thread'), title: label }),
  z.object({ kind: z.literal('media'), title: label }),
  z.object({ kind: z.literal('work'), title: label, workId: label, version: z.number() }),
  z.object({ kind: z.literal('project-screening'), title: label, input: z.object({ ownerRevision: z.number() }) }),
  z.object({ kind: z.literal('workspace_file'), path: label }),
]);
type Attachment = z.infer<typeof attachment>;

const rich = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('card'),
    title: label,
    bodyMarkdown: optionalText,
    fields: z.array(z.object({ label, value: label })).optional(),
  }),
  z.object({ kind: z.literal('diff'), filePath: label, diff: label }),
  z.object({
    kind: z.literal('checklist'),
    title: optionalText,
    items: z.array(z.object({ checked: z.boolean().optional(), text: label })),
  }),
  z.object({
    kind: z.literal('media_gallery'),
    title: optionalText,
    items: z.array(z.object({ caption: optionalText, alt: optionalText })),
  }),
  z.object({ kind: z.literal('audio'), title: optionalText, text: optionalText }),
  z.object({
    kind: z.literal('interactive'),
    title: optionalText,
    description: optionalText,
    options: z.array(z.object({ label, description: optionalText })),
  }),
  z.object({ kind: z.literal('html_widget'), title: optionalText }),
  z.object({ kind: z.literal('file'), fileName: label }),
]);

function attachmentText(block: Exclude<Attachment, { kind: 'quote' }>): string {
  switch (block.kind) {
    case 'asset':
      return `[素材: ${block.name} · ${block.indexedVersionRef} · ${block.work.reference.contentRef}@${block.work.reference.ownerRevision}]`;
    case 'thread':
      return `[对话: ${block.title}]`;
    case 'media':
      return `[作品: ${block.title}]`;
    case 'work':
      return `[作品: ${block.title} · ${block.workId}@${block.version}]`;
    case 'project-screening':
      return `[审片: ${block.title} · 输入 v${block.input.ownerRevision}]`;
    case 'workspace_file':
      return `[文件: ${block.path}]`;
  }
}

function contentText(block: Exclude<PluginMessageContent, { type: 'context_attachment' }>): string | null {
  switch (block.type) {
    case 'text':
      return block.text;
    case 'image':
      return block.alt?.trim() ? `[图片: ${block.alt.trim()}]` : '[图片]';
    case 'file':
      return `[文件: ${block.fileName}]`;
    case 'code':
      return `${block.filename?.trim() ? `[代码: ${block.filename.trim()}]` : '[代码]'}\n${block.code}`;
    default:
      return null;
  }
}

function cardText(
  title: string,
  markdown: string | undefined,
  fields: readonly { label: string; value: string }[] = [],
) {
  return [`[卡片: ${title}]`, markdown?.trim(), ...fields.map((field) => `${field.label}: ${field.value}`)]
    .filter(Boolean)
    .join('\n');
}

function readRichText(value: unknown): string | null {
  const parsed = rich.safeParse(value);
  if (!parsed.success) return null;
  const block = parsed.data;
  const title = 'title' in block ? block.title?.trim() : undefined;
  switch (block.kind) {
    case 'card':
      return cardText(block.title, block.bodyMarkdown, block.fields);
    case 'diff':
      return `[Diff: ${block.filePath}]\n${block.diff}`;
    case 'checklist':
      return [
        title ? `[清单: ${title}]` : '[清单]',
        ...block.items.map((item) => (item.checked ? '[x] ' : '[ ] ') + item.text),
      ].join('\n');
    case 'media_gallery':
      return [
        title ? `[图片集: ${title}]` : '[图片集]',
        ...block.items.map((item) => item.caption?.trim() || item.alt?.trim() || '[图片]'),
      ].join('\n');
    case 'audio':
      return [title ? `[音频: ${title}]` : '[音频]', block.text?.trim()].filter(Boolean).join('\n');
    case 'interactive':
      return cardText(
        title || '交互选项（只读）',
        block.description,
        block.options.map((option) => ({
          label: option.label,
          value: option.description?.trim() || '选项',
        })),
      );
    case 'html_widget':
      return cardText(title || '交互内容（只读）', '原交互内容未在转发卡中执行。');
    case 'file':
      return `[文件: ${block.fileName}]`;
  }
}

type Quote = Extract<Attachment, { kind: 'quote' }>;
async function quoteParts(
  quote: Quote,
  message: PluginMessage,
  readAuthor: (threadId: string, messageId: string) => Promise<string | null | undefined>,
) {
  const source = quote.source;
  const linked = 'threadId' in source;
  const author = linked ? await readAuthor(source.threadId, source.messageId) : undefined;
  const sourceAuthor = author === undefined ? 'unknown (see source coordinate)' : (author ?? 'user');
  const coordinate = linked
    ? `${source.threadId}#${source.messageId}`
    : source.kind === 'workspace_file'
      ? source.path
      : 'collective:' +
        JSON.stringify([source.serviceInstanceId, source.collectiveId, source.channelId, source.eventId]);
  return [
    { heading: `[Quoted text; author ${sourceAuthor}; source ${coordinate}]`, text: quote.text },
    { heading: `[Comment author ${message.catId ?? 'user'}; outer message ${message.id}]`, text: quote.comment ?? '' },
  ];
}

function decodeContentBlock(block: PluginMessageContent): string | Quote | null {
  if (block.type !== 'context_attachment') return contentText(block);
  const parsed = attachment.safeParse(block.attachment);
  if (!parsed.success) return null;
  return parsed.data.kind === 'quote' ? parsed.data : attachmentText(parsed.data);
}

export async function projectCurationMessage(
  message: PluginMessage,
  readAuthor: (threadId: string, messageId: string) => Promise<string | null | undefined>,
): Promise<CurationMessageFrame> {
  const author = message.catId ?? 'user';
  const hasBody = Boolean(message.content.trim());
  const body = hasBody ? [message.content] : [];
  const quotes: Quote[] = [];
  for (const block of message.contentBlocks ?? []) {
    if (block.type === 'text' && hasBody) continue;
    const part = decodeContentBlock(block);
    if (!part) continue;
    if (typeof part === 'string') body.push(part);
    else quotes.push(part);
  }
  const richText = (message.extra?.rich?.blocks ?? []).map(readRichText).filter((part) => part !== null);
  body.push(...richText);
  return {
    id: message.id,
    heading: `[message ${message.id}] [${new Date(message.timestamp).toISOString()}] [author ${author}]`,
    parts: [
      { heading: `[Body author ${author}]`, text: body.filter((part) => part.trim()).join('\n') },
      ...(await Promise.all(quotes.map((quote) => quoteParts(quote, message, readAuthor)))).flat(),
    ],
  };
}
