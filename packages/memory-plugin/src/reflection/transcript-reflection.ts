import {
  buildReflectionSourceKey,
  type ExtractedReflectionDelta,
  isEarlierReflectionSource,
} from '@clowder-ai/plugin-memory-contract/governance';
import type { openMemoryStorage } from '../open-memory-storage.js';
import { reflectionDateKey } from './household-date.js';
import { MemoryReflectionStore } from './MemoryReflectionStore.js';
import { extractTranscriptReflection, REFLECTION_DAILY_BUDGET } from './public-reflection-extractor.js';

export interface ReflectionTranscriptSession {
  readonly ownerUserId: string;
  readonly catId: string;
  readonly threadId: string;
  readonly sessionId: string;
  readonly entries: readonly {
    readonly role: 'user' | 'assistant' | 'system';
    readonly content: string;
    readonly eventNo: number;
    readonly eventAt: number;
    readonly invocationId?: string;
  }[];
}

/** Own the F271 ledger for already authorized, chat-projected session entries. */
export function createTranscriptReflection(
  storage: Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'runWrite'>,
  deps: {
    ownerUserId: string;
    assertCurrent(): Promise<void>;
    getHouseholdTimeZone?: () => string | undefined;
    now?: () => number;
  },
) {
  const ledger = new MemoryReflectionStore(storage.db);
  const now = deps.now ?? Date.now;
  return async (
    sessions: readonly ReflectionTranscriptSession[],
    options: { sourceLocalDate?: string; signal?: AbortSignal } = {},
  ) => {
    const { ownerUserId } = deps;
    const catId = sessions[0]?.catId;
    if (!catId || sessions.some((session) => session.ownerUserId !== ownerUserId || session.catId !== catId))
      throw new Error('Reflection batch requires one admitted owner and member');
    const startedAt = now();
    const localDate = reflectionDateKey(deps.getHouseholdTimeZone?.());
    const sourceEventTimes: Record<string, number> = {};
    const merged = new Map<string, ExtractedReflectionDelta>();
    for (const { threadId, sessionId, entries } of sessions) {
      options.signal?.throwIfAborted();
      const admitted = options.sourceLocalDate
        ? entries.filter((entry) => localDate(entry.eventAt) === options.sourceLocalDate)
        : entries;
      const outputs = extractTranscriptReflection(
        admitted.map(({ role, content, invocationId, eventNo, eventAt }) => ({
          role,
          content,
          sourceRef: { threadId, sessionId, eventNo, eventAt, ...(invocationId ? { invocationId } : {}) },
        })),
        catId,
      );
      for (const output of outputs) {
        const sourceKey = buildReflectionSourceKey(output.sourceRef);
        const eventAt = output.sourceRef.eventAt!;
        const previous = sourceEventTimes[sourceKey];
        if (previous !== undefined && previous !== eventAt)
          throw new Error('Reflection source event time changed within one batch');
        sourceEventTimes[sourceKey] = eventAt;
        const key = [output.destination, output.kind, output.normalizedClaim].join('\0');
        const existing = merged.get(key);
        if (!existing || isEarlierReflectionSource(output.sourceRef, existing.sourceRef)) merged.set(key, output);
      }
    }
    const outputs = [...merged.values()];
    return storage.runWrite(async () => {
      await deps.assertCurrent();
      options.signal?.throwIfAborted();
      return ledger.acceptBatch({
        ownerUserId,
        catId,
        createdAt: new Date(startedAt).toISOString(),
        householdLocalDate: localDate(startedAt),
        budget: REFLECTION_DAILY_BUDGET,
        outputs,
        sourceEventTimes,
      });
    });
  };
}
