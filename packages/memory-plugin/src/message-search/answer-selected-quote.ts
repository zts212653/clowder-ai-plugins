import { resolveSharedMarkdownSelection } from './answer-markdown.js';
import type { AnswerRow, AnswerSourceReader } from './answer-published-source.js';
import type { SelectedMessageSource } from './answer-selection-schema.js';
import {
  type AnswerSourcePart,
  answerSourceParts,
  selectedMessageContext,
  selectedMessageHeadings,
} from './answer-source-parts.js';

type AdmittedAnswerSource = NonNullable<Awaited<ReturnType<AnswerSourceReader>>>;
type MessageSourceSelection = NonNullable<AnswerRow['selection']>;

export class AnswerSelectionError extends Error {
  readonly statusCode = 409;
}

function boundary(text: string, at: number): boolean {
  const previous = text.charCodeAt(at - 1),
    current = text.charCodeAt(at);
  return !(previous >= 0xd800 && previous <= 0xdbff && current >= 0xdc00 && current <= 0xdfff);
}

function locate(parts: AnswerSourcePart[], input: SelectedMessageSource) {
  const matches: Array<{ part: AnswerSourcePart; start: number; end: number }> = [];
  for (const part of parts) {
    if (input.part && JSON.stringify(input.part) !== JSON.stringify(part.part)) continue;
    if (input.range) {
      const { start, end } = input.range;
      if (
        end <= part.text.length &&
        part.text.slice(start, end) === input.quote &&
        boundary(part.text, start) &&
        boundary(part.text, end)
      )
        matches.push({ part, start, end });
      continue;
    }
    for (let at = part.text.indexOf(input.quote); at >= 0; at = part.text.indexOf(input.quote, at + 1)) {
      const end = at + input.quote.length;
      if (boundary(part.text, at) && boundary(part.text, end)) matches.push({ part, start: at, end });
      if (matches.length > 1) return null;
    }
  }
  return matches.length === 1 ? matches[0] : null;
}

/** Verify the whole reproduced quote, not merely a convenient phrase in another message. */
async function quotedOrigin(part: AnswerSourcePart, read: AnswerSourceReader) {
  const quotation = part.quotation;
  const source = quotation?.source;
  if (!quotation || source?.kind !== 'message' || source.artifactFile || !source.threadId || !source.messageId)
    return undefined;
  const coordinate = { threadId: source.threadId, messageId: source.messageId };
  const original = await read(coordinate);
  if (!original) return undefined;
  const parts = answerSourceParts(original.message);
  const matches = parts.flatMap((candidate) => {
    if (candidate.part.kind === 'quote') return [];
    const raw = quotation.text;
    const range =
      candidate.part.kind === 'code'
        ? locate([candidate], {
            ...coordinate,
            contentRevision: original.revision,
            quote: raw,
            reason: 'origin',
          })
        : resolveSharedMarkdownSelection(candidate.text, raw);
    return range ? [{ candidate, start: range.start }] : [];
  });
  if (matches.length !== 1) return undefined;
  return {
    ...coordinate,
    contentRevision: original.revision,
    sourceDigest: original.message.publication.sourceDigest,
    speaker: original.message.publication.attribution.speaker,
    ...(original.message.publication.attribution.speakerLabel
      ? { speakerLabel: original.message.publication.attribution.speakerLabel }
      : {}),
    timestamp: original.message.timestamp,
    headingPath: selectedMessageHeadings(parts, matches[0].candidate, matches[0].start),
  };
}

export async function verifySelectedMessageQuote(
  input: SelectedMessageSource,
  admitted: AdmittedAnswerSource,
  read: AnswerSourceReader,
): Promise<MessageSourceSelection> {
  if (input.contentRevision !== admitted.revision) throw new AnswerSelectionError('Selected source revision changed');
  const parts = answerSourceParts(admitted.message);
  const sourceDigest = admitted.message.publication.sourceDigest;
  const found = locate(parts, input);
  if (!found) throw new AnswerSelectionError('Selected quote is absent or ambiguous; supply its exact part and range');
  const { part, start, end } = found;
  const quotation = part.quotation;
  const origin = quotation ? await quotedOrigin(part, read) : undefined;
  return {
    v: 1,
    quote: input.quote,
    reason: input.reason,
    part: part.part,
    range: { start, end },
    sourceDigest,
    context: selectedMessageContext(part.text, start, end),
    headingPath: selectedMessageHeadings(parts, part, start),
    ...(quotation
      ? {
          quotation: {
            text: quotation.text.slice(0, 2000),
            truncated: quotation.text.length > 2000,
            ...(origin ? { origin } : {}),
          },
          ...(quotation.comment
            ? { comment: { text: quotation.comment.slice(0, 2000), truncated: quotation.comment.length > 2000 } }
            : {}),
        }
      : {}),
  };
}
