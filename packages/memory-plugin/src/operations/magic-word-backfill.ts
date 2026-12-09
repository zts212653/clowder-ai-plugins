import type { EventConfidence, EventMemoryRecord } from '@clowder-ai/plugin-memory-contract/event';
import { detectMagicWords } from './magic-word-detector.js';

export interface MagicWordMeaning { word: string; meaning: string; action: string }
export interface MagicWordHit { word: string; index: number; confidence: EventConfidence }

const MEANING_LINE = /^-\s*「([^」]+)」\s*=\s*(.+?)\s*→\s*(.+?)\s*$/;

export function parseMagicWordMeanings(governanceContent: string): MagicWordMeaning[] {
  const meanings = governanceContent.split('\n').flatMap((line) => {
    const match = MEANING_LINE.exec(line);
    return match?.[1] && match[2] && match[3]
      ? match[1].split('／').map((word) => ({ word: word.trim(), meaning: match[2]!, action: match[3]! })).filter(({ word }) => word.length > 0)
      : [];
  });
  return [...new Map(meanings.map((meaning) => [meaning.word, meaning])).values()];
}

export function detectGradedMagicWords(content: string, governanceContent: string, authoredByOwner: boolean): MagicWordHit[] {
  const words = parseMagicWordMeanings(governanceContent).map(({ word }) => word);
  const hits = detectMagicWords(content, words);
  const distinct = new Set(hits.map(({ word }) => word));
  const defined = Array.from(content.matchAll(/「([^「」]+)」\s*(?:[=＝:：]|就是|指的是|指|表示|意思是|的意思)/gu))
    .some((match) => distinct.has(match[1]!));
  const low = !authoredByOwner || distinct.size >= 3 || defined;
  const high = !low && /(?<![\w.%+-])@[A-Za-z][A-Za-z0-9_-]*/u.test(content);
  return hits.map((hit) => ({ ...hit, confidence: low ? 'low' : high ? 'high' : 'mid' }));
}

export function buildBackfillEvent(message: {
  id: string;
  threadId: string;
  timestamp: number;
  content: string;
  mentions: readonly string[];
  extra?: { targetCats?: readonly string[] };
}, hit: MagicWordHit): EventMemoryRecord {
  return {
    type: hit.word,
    trigger: 'human_brake',
    cat: message.extra?.targetCats?.[0] ?? message.mentions[0] ?? 'unknown',
    threadId: message.threadId,
    messageId: message.id,
    timestamp: message.timestamp,
    summary: message.content.length > 200 ? `${message.content.slice(0, 200)}…` : message.content,
    cognitiveTransition: hit.confidence === 'low' ? null : 'user_brake',
    relatedHarness: null,
    confidence: hit.confidence,
  };
}
