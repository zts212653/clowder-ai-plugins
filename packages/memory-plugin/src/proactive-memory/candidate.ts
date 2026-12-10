import type { PluginMessagingHost } from '@clowder-ai/plugin-sdk';
import { extractCandidatePhrases } from '../people/people-lexical-phrases.js';
import { normalizeCandidatePhrase } from '../people/people-registered-target.js';

export type ReadOwnerWindow = NonNullable<PluginMessagingHost['readOwnerMessageWindow']>;
export type OwnerWindow = Extract<Awaited<ReturnType<ReadOwnerWindow>>, { kind: 'complete' }>;
const day = 24 * 60 * 60 * 1000;
export const candidatePolicy = {
  windowMs: 7 * day, recentWindowMs: day, minDistinctThreads: 2, minDistinctMessages: 3,
  minBackgroundMessages: 4, minRecentBurstLift: 2, maxNudgesPerTurn: 3,
};

type Occurrence = {
  displayPhrase: string;
  hasCompleteSegment: boolean;
  messageIdsByThread: Map<string, Set<string>>;
};

export function detectProactiveCandidates({ rows, untilInclusive }: OwnerWindow, stillWorking = () => true) {
  const sinceInclusive = Math.max(0, untilInclusive - candidatePolicy.windowMs);
  const recentSinceInclusive = Math.max(sinceInclusive, untilInclusive - candidatePolicy.recentWindowMs);
  const backgroundIds = new Set(rows.filter(({ occurredAt }) => occurredAt < recentSinceInclusive).map(({ id }) => id));
  const recentEligibleMessageCount = rows.length - backgroundIds.size;
  const occurrences = new Map<string, Occurrence>();
  for (const { id, threadId, text } of rows) {
    if (!stillWorking()) return [];
    const extracted = extractCandidatePhrases(text, stillWorking);
    if (!stillWorking()) return [];
    const complete = new Map<string, string>();
    const phrases = new Map<string, string>();
    for (const phrase of extracted.completeSegments) {
      if (!stillWorking()) return [];
      complete.set(normalizeCandidatePhrase(phrase), phrase);
    }
    for (const phrase of extracted.phrases) {
      if (!stillWorking()) return [];
      phrases.set(normalizeCandidatePhrase(phrase), phrase);
    }
    for (const [normalized, phrase] of phrases) {
      if (!stillWorking()) return [];
      const completeDisplay = complete.get(normalized);
      let occurrence = occurrences.get(normalized);
      if (!occurrence) {
        occurrence = {
          displayPhrase: completeDisplay ?? phrase,
          hasCompleteSegment: completeDisplay !== undefined,
          messageIdsByThread: new Map(),
        };
        occurrences.set(normalized, occurrence);
      } else if (!occurrence.hasCompleteSegment && completeDisplay !== undefined) {
        occurrence.displayPhrase = completeDisplay;
        occurrence.hasCompleteSegment = true;
      }
      let messages = occurrence.messageIdsByThread.get(threadId);
      if (!messages) {
        messages = new Set();
        occurrence.messageIdsByThread.set(threadId, messages);
      }
      messages.add(id);
    }
  }

  const ratio = (count: number, total: number) => total ? count / total : 0;
  const candidates = [...occurrences].flatMap(([normalizedPhrase, occurrence]) => {
    if (!stillWorking()) return [];
    const distinctThreadCount = occurrence.messageIdsByThread.size;
    if (!occurrence.hasCompleteSegment || distinctThreadCount < candidatePolicy.minDistinctThreads) return [];
    const occurrencesById = [...occurrence.messageIdsByThread.values()].flatMap((ids) => [...ids]);
    const distinctMessageCount = occurrencesById.length;
    if (distinctMessageCount < candidatePolicy.minDistinctMessages) return [];
    const backgroundCount = occurrencesById.filter((id) => backgroundIds.has(id)).length;
    const recentCount = distinctMessageCount - backgroundCount;
    const backgroundShare = ratio(backgroundCount, backgroundIds.size);
    const recentShare = ratio(recentCount, recentEligibleMessageCount);
    if (backgroundIds.size >= candidatePolicy.minBackgroundMessages &&
        (recentCount === 0 || recentShare < backgroundShare * candidatePolicy.minRecentBurstLift)) return [];
    return [{
      phrase: occurrence.displayPhrase, normalizedPhrase, distinctThreadCount, distinctMessageCount,
      messageShare: ratio(distinctMessageCount, rows.length),
      window: { sinceInclusive, untilInclusive },
      frequency: {
        background: {
          untilExclusive: recentSinceInclusive, eligibleMessageCount: backgroundIds.size,
          distinctMessageCount: backgroundCount, messageShare: backgroundShare,
        },
        recentBurst: {
          sinceInclusive: recentSinceInclusive, eligibleMessageCount: recentEligibleMessageCount,
          distinctMessageCount: recentCount, messageShare: recentShare,
        },
      },
      sourceCoordinates: [...occurrence.messageIdsByThread].sort(([left], [right]) => left.localeCompare(right))
        .map(([threadId, ids]) => ({ threadId, messageIds: [...ids].sort() })),
    }];
  });
  if (!stillWorking()) return [];
  const distinct = [];
  for (const candidate of candidates) {
    let contained = false;
    for (const other of candidates) {
      if (!stillWorking()) return [];
      if (other.normalizedPhrase !== candidate.normalizedPhrase && other.normalizedPhrase.includes(candidate.normalizedPhrase)) {
        contained = true;
        break;
      }
    }
    if (!contained) distinct.push(candidate);
  }
  return distinct.sort((left, right) =>
    left.messageShare - right.messageShare ||
    right.distinctThreadCount - left.distinctThreadCount ||
    right.distinctMessageCount - left.distinctMessageCount ||
    [...right.normalizedPhrase].length - [...left.normalizedPhrase].length ||
    left.normalizedPhrase.localeCompare(right.normalizedPhrase),
  );
}

export type ProactiveCandidate = ReturnType<typeof detectProactiveCandidates>[number];
export type EligibleRecurrenceKind = 'unregistered' | 'registered_entity' | 'registered_person';

export function formatProactiveContext(candidates: readonly (ProactiveCandidate & { registryKind: EligibleRecurrenceKind })[]) {
  if (!candidates.length) return '';
  const lines = candidates.map((candidate) =>
    `- 「${candidate.phrase}」: ${candidate.distinctThreadCount} threads / ${candidate.distinctMessageCount} messages; window ` +
    `${new Date(candidate.window.sinceInclusive).toISOString()}..${new Date(candidate.window.untilInclusive).toISOString()}\n` +
    `  ↳ background ${candidate.frequency.background.distinctMessageCount}/${candidate.frequency.background.eligibleMessageCount} messages; ` +
    `recent ${candidate.frequency.recentBurst.distinctMessageCount}/${candidate.frequency.recentBurst.eligibleMessageCount} messages\n` +
    `  ↳ registry=${candidate.registryKind}${candidate.registryKind === 'unregistered' ? '' : '; known-person delta'}\n` +
    `  ↳ ${candidate.sourceCoordinates.map(({ threadId, messageIds }) => threadId + '#' + messageIds.join(',')).join(' | ')}`,
  );
  return '\n[proactive-memory-candidate]\n' +
    '以下仅为同一 owner 公开 workspace 消息的机械重复统计；未分类，也未判断重要性：\n' +
    lines.join('\n') + '\n[/proactive-memory-candidate]';
}
