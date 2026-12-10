import type { TurnInitPayload } from '@clowder-ai/plugin-contract';
import type { PluginMessagingHost } from '@clowder-ai/plugin-sdk';
import { z } from 'zod';

const windowSignalSchema = z.object({
  subjectKey: z.string().min(1),
  tokenBudget: z.number().int().nonnegative(),
  currentMessageId: z.string().optional(),
  recentUserMessageIds: z.array(z.string()).max(2),
  maxReferences: z.number().int().nonnegative(),
  timeoutMs: z.number().int().positive(),
}).strict();
export const contextWindowSignal = (value: unknown) => windowSignalSchema.safeParse(value);

function stripStructuralEnvelope(raw: string): string {
  const withoutL0Staging = stripTypedL0Staging(raw);
  const stripped = withoutL0Staging
    // Block-delimited sections (navigation, conversation history)
    .replace(/\[导航\][\s\S]*?\[\/导航\]/g, '')
    .replace(/\[对话历史[^\]]*\][\s\S]*?\[\/对话历史\]/g, '')
    // Single-line typed metadata patterns. Generic blockquotes are user semantics.
    .replace(/^\[System:.*\]$/gm, '')
    .replace(/^Identity:.*$/gm, '')
    .replace(/^📨.*$/gm, '')
    .replace(/^---+$/gm, '');
  if (stripped === raw) return raw;
  return stripped.replace(/\n{3,}/g, '\n\n').trim();
}

function stripTypedL0Staging(raw: string): string {
  const lines = raw.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim().length > 0);
  if (start < 0 || !/^>\s*L0 Staging Layer\b/.test(lines[start] ?? '')) return raw;

  const typedSeparator = lines.findIndex((line, index) => index > start && /^---+$/.test(line.trim()));
  if (typedSeparator >= 0) {
    return [...lines.slice(0, start), ...lines.slice(typedSeparator + 1)].join('\n');
  }

  let end = start;
  while (end + 1 < lines.length && /^>/.test(lines[end + 1] ?? '')) end += 1;
  return [...lines.slice(0, start), ...lines.slice(end + 1)].join('\n');
}


function queryText(text: string, chars: number) {
  const plain = stripStructuralEnvelope(text);
  const last = plain.charCodeAt(chars - 1);
  return plain.slice(0, plain.length > chars && last >= 0xd800 && last <= 0xdbff ? chars - 1 : chars);
}

export async function readSmartWindowQuery(
  turn: TurnInitPayload,
  window: z.infer<typeof windowSignalSchema>,
  title: string | null,
  messages: Pick<PluginMessagingHost, 'get'>,
) {
  const reads = await Promise.all(window.recentUserMessageIds.map((id) =>
    id === turn.triggerMessage.id && turn.triggerMessage.origin === 'human'
      ? Promise.resolve(turn.triggerMessage.text)
      : messages.get(id).then((message) =>
          message?.threadId === turn.threadId && message.from?.kind === 'user' &&
          message.from.userId === turn.ownerUserId ? message.content : undefined),
  ));
  const current = window.currentMessageId === turn.triggerMessage.id ? turn.triggerMessage.text : '';
  return [
    title,
    queryText(current, 300),
    ...reads.filter((text): text is string => Boolean(text)).map((text) => queryText(text, 200)),
  ].filter(Boolean).join(' ').trim();
}
