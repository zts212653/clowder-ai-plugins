import type { PluginActionContext, PluginSessionArchive, PluginThreadHost } from '@clowder-ai/plugin-sdk';
import { z } from 'zod';
import type { openMemoryStorage } from '../open-memory-storage.js';
import { reflectionDateKey } from './household-date.js';
import { createTranscriptReflection, type ReflectionTranscriptSession } from './transcript-reflection.js';

export const dailyReflectionSchedule = 'f271-daily-context-reflection';
const sealEvent = z.object({
  ownerUserId: z.string().min(1),
  threadId: z.string().min(1),
  sessionId: z.string().min(1),
  catId: z.string().min(1),
  sealReason: z.string(),
  timeZone: z.string().optional(),
}).strict();

export function createSessionArchiveReflection(
  storage: Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'runWrite'>,
  threads: Pick<PluginThreadHost, 'list' | 'listSessionArchives' | 'readSessionArchive'>,
  ownerUserId: string,
  now: () => number = Date.now,
) {
  const listArchives = threads.listSessionArchives?.bind(threads);
  const readArchivePage = threads.readSessionArchive?.bind(threads);
  if (!listArchives || !readArchivePage) return undefined;
  const listPage = listArchives;
  const readPage = readArchivePage;

  async function* archives(threadId: string, signal?: AbortSignal) {
    let before: { updatedAt: number; sessionId: string } | undefined;
    for (;;) {
      signal?.throwIfAborted();
      const page = await listPage({ threadId, limit: 50, ...(before ? { before } : {}) });
      yield* page;
      const last = page.at(-1);
      if (page.length < 50 || !last) return;
      before = { updatedAt: last.updatedAt, sessionId: last.sessionId };
    }
  }

  async function readSession(
    session: PluginSessionArchive,
    owner: string,
    signal?: AbortSignal,
    include?: (t: number) => boolean,
  ) {
    const entries: ReflectionTranscriptSession['entries'][number][] = [];
    let cursor: { eventNo: number } | undefined;
    do {
      signal?.throwIfAborted();
      const page = await readPage({
        threadId: session.threadId, sessionId: session.sessionId, revision: session.revision, limit: 100,
        ...(cursor ? { cursor } : {}),
      });
      if (page.status !== 'ready') return null;
      entries.push(...page.events.filter(({ t }) => !include || include(t)).map(({ kind, content, eventNo, t, invocationId }) => ({
        role: kind === 'text' ? 'assistant' as const : kind, content, eventNo, eventAt: t, invocationId,
      })));
      if (page.next && cursor && page.next.eventNo <= cursor.eventNo) throw new Error('Archive cursor did not advance');
      cursor = page.next;
    } while (cursor);
    return { ownerUserId: owner, threadId: session.threadId, sessionId: session.sessionId, catId: session.catId, entries };
  }

  return {
    async onSessionSealed(value: unknown, caller?: PluginActionContext) {
      const event = sealEvent.parse(value);
      if (!caller || caller.userId !== event.ownerUserId || caller.catId !== event.catId ||
        caller.threadId !== event.threadId || caller.invocationId !== event.sessionId) return;
      const { signal } = caller;
      await caller.assertCurrent();
      for await (const session of archives(event.threadId, signal)) {
        if (session.sessionId !== event.sessionId || session.catId !== event.catId || session.status !== 'sealed' ||
          session.scope === 'scoped') continue;
        const input = await readSession(session, event.ownerUserId, signal);
        if (!input) return;
        const reflect = createTranscriptReflection(storage, {
          ownerUserId: event.ownerUserId, assertCurrent: () => caller.assertCurrent(), now,
          getHouseholdTimeZone: () => event.timeZone,
        });
        return reflect([input], { signal });
      }
    },
    async runDaily(timeZone: string, signal: AbortSignal) {
      const localDate = reflectionDateKey(timeZone);
      const previous = new Date(`${localDate(now())}T12:00:00.000Z`);
      previous.setUTCDate(previous.getUTCDate() - 1);
      const sourceLocalDate = previous.toISOString().slice(0, 10);
      const sessions: PluginSessionArchive[] = [];
      let before: { lastActiveAt: number; id: string } | undefined;
      for (;;) {
        signal.throwIfAborted();
        const page = await threads.list({ limit: 50, ...(before ? { before } : {}) });
        for (const thread of page) {
          for await (const session of archives(thread.id, signal)) {
            if (session.scope === 'home' &&
              localDate(session.createdAt) <= sourceLocalDate && localDate(session.updatedAt) >= sourceLocalDate) {
              sessions.push(session);
            }
          }
        }
        const last = page.at(-1);
        if (page.length < 50 || !last) break;
        before = { lastActiveAt: last.lastActiveAt, id: last.id };
      }
      sessions.sort((left, right) => left.catId.localeCompare(right.catId) ||
        (left.sealedAt ?? left.updatedAt) - (right.sealedAt ?? right.updatedAt) ||
        left.sessionId.localeCompare(right.sessionId));
      const batches = new Map<string, PluginSessionArchive[]>();
      for (const session of sessions) {
        const batch = batches.get(session.catId);
        if (batch) batch.push(session);
        else batches.set(session.catId, [session]);
      }
      const reflect = createTranscriptReflection(storage, {
        ownerUserId, now, getHouseholdTimeZone: () => timeZone, async assertCurrent() { signal.throwIfAborted(); },
      });
      const totals = { sourceLocalDate, sessionsConsidered: sessions.length, accepted: 0, duplicates: 0, rejected: 0 };
      for (const batch of batches.values()) {
        const accepted: ReflectionTranscriptSession[] = [];
        for (const session of batch) {
          const input = await readSession(session, ownerUserId, signal, (t) => localDate(t) === sourceLocalDate);
          if (input) accepted.push(input);
        }
        if (!accepted.length) continue;
        const result = await reflect(accepted, { signal });
        totals.accepted += result.accepted.length;
        totals.duplicates += result.duplicates.length;
        totals.rejected += result.rejected.length;
      }
      return totals;
    },
  };
}
