import {
  cueRecallPageDispatchSchema,
  cueRecallThreadEventsDispatchSchema,
  cueRecallThreadEventsResponseSchema,
  cueRecallPageStatsDispatchSchema,
  cueRecallPageResultSchema,
  type CueRecallPageResult,
  type CueRecallSourceView,
  type MemoryRecallPageSourcePort,
} from '@clowder-ai/plugin-memory-contract/cue';
import { type MemoryPeopleLegacyReadPort, personIdentitySchema } from '@clowder-ai/plugin-memory-contract/people';
import type { MemoryCueInvocationEntry, MemoryRecallTimelineResult } from '@clowder-ai/plugin-memory-contract/recall';
import Database from 'better-sqlite3';
import { z } from 'zod';
import { MemoryCueEpisodeStore } from '../cue/MemoryCueEpisodeStore.js';
import { projectInvocationCues } from '../cue/project-invocation-cues.js';
import type { MemoryHostPorts } from '../host-port.js';
import type { createRecallCueSourceView } from './recall-cue-source-view.js';
import {
  dispatchRecallCandidate,
  dispatchRecallEvent,
  dispatchRecallStats,
  dispatchRecallTimeline,
} from './recall-read.js';

const day = 86_400_000;
const evidenceKinds = [
  'feature',
  'decision',
  'architecture',
  'lesson',
  'plan',
  'phase',
  'research',
  'spec',
  'adr',
  'discussion',
];
const sharedEvidence = new Set(['operational_precedent', 'decision', 'project_knowledge', 'message_evidence']);
const statuses = new Set([
  'counted',
  'no_results',
  'overflow',
  'error',
  'timeout',
  'cancelled',
  'parser_miss',
  'result_unmerged',
  'legacy_unknown',
]);
const eventCandidates = z.object({ anchor: z.string(), docKind: z.string().optional() }).array();

export type RecallPageSources = Omit<MemoryRecallPageSourcePort, 'admitRecallThreadEvents'> & {
  admitRecallThreadEvents?(input: { threadId: string }): Promise<{ includeMatter: boolean; shared?: boolean } | null>;
  listRecallPageThreads?(): Promise<readonly { id: string; title: string; shared: boolean }[]>;
};

function createRecallCandidateView(
  db: Database.Database,
  owner: string,
  host: Pick<MemoryRecallPageSourcePort, 'readRecallThread'>,
  people: Pick<MemoryPeopleLegacyReadPort, 'get'> | undefined,
) {
  const candidateCache = new Map<string, Promise<CueRecallSourceView>>();

  const resolveCandidate = async (anchor: string): Promise<CueRecallSourceView> => {
    if (anchor.startsWith('thread-')) {
      const threadId = anchor.slice('thread-'.length);
      const thread = await host.readRecallThread({ threadId });
      return {
        kind: 'thread',
        title: thread?.title?.trim() || undefined,
        href: thread ? '/thread/' + encodeURIComponent(threadId) : null,
      };
    }
    if (anchor.startsWith('person-memory:')) {
      const personId = anchor.slice('person-memory:'.length);
      const result = { kind: 'person_entity', href: null };
      if (!people || !/^person_[A-Za-z0-9_-]+$/.test(personId)) return result;
      const raw = await people.get({ family: 'person', id: personId });
      const person = raw ? personIdentitySchema.parse(JSON.parse(raw)) : null;
      return person?.ownerUserId === owner && person.personId === personId && person.status === 'active'
        ? { ...result, title: person.displayName }
        : result;
    }
    const doc = dispatchRecallCandidate(db, { operation: 'recall.candidate', input: { anchor, kinds: evidenceKinds } });
    return doc?.title.trim() ? { ...doc, href: '/memory/search?q=' + encodeURIComponent(anchor) } : { href: null };
  };
  const readCandidate = (anchor: string) => {
    let pending = candidateCache.get(anchor);
    if (!pending) {
      pending = resolveCandidate(anchor).catch(() => ({
        href: null,
        titleStatus: 'unavailable' as const,
        ...(anchor.startsWith('thread-')
          ? { kind: 'thread' }
          : anchor.startsWith('person-memory:')
            ? { kind: 'person_entity' }
            : {}),
      }));
      candidateCache.set(anchor, pending);
    }
    return pending;
  };
  return readCandidate;
}

export async function dispatchCueRecallPage(
  db: Database.Database,
  source: MemoryHostPorts['memorySource'],
  owner: string,
  host: RecallPageSources,
  people: Pick<MemoryPeopleLegacyReadPort, 'get'> | undefined,
  value: unknown,
  readOwnerCue: ReturnType<typeof createRecallCueSourceView>,
  now = Date.now(),
) {
  const { input } = cueRecallPageDispatchSchema.parse(value);
  const unavailable = { status: 503, error: 'Recall reader unavailable' } as const;
  try {
    const caller = await source.caller();
    if (caller.userId !== owner || caller.viewer.type !== 'user')
      return { status: 403, error: 'Owner required' } as const;
    const admitCueInvocation = source.admitCueInvocation;
    if (!admitCueInvocation) return unavailable;
    await source.assertCurrent();
    const listed = await (host.listRecallPageThreads?.() ??
      host.listRecallThreads().then((rows) => rows.map((row) => ({ ...row, shared: false }))));
    const threads = new Map(
      listed.filter(({ id }) => !input.threadId || input.threadId === id).map((row) => [row.id, row]),
    );
    const to = input.cursor?.to ?? now;
    const from = input.days === '0' ? 0 : Math.max(0, to - Number(input.days) * day);
    const timeline: MemoryRecallTimelineResult = [];
    const verified = new Set<string>();
    const threadIds = [...threads.keys()];
    const limit = listed.some((row) => row.shared) ? 100 : input.limit;
    let before = input.cursor && { at: input.cursor.at, key: input.cursor.key };
    while (timeline.length <= input.limit) {
      const scan = await dispatchRecallTimeline(db, source, {
        operation: 'recall.timeline',
        input: { threadIds, from, to, source: input.source, catId: input.catId, limit, before },
      });
      for (const row of scan) {
        if (threads.get(row.thread_id)?.shared) {
          // The shared thread is visible but old recall rows have no owner field.
          if (!row.invocation_id) continue;
          const key = JSON.stringify([row.thread_id, row.invocation_id]);
          if (!verified.has(key)) {
            const access = await admitCueInvocation({ threadId: row.thread_id, invocationId: row.invocation_id });
            if (access.status === 503) return unavailable;
            if (access.status !== 200) continue;
            verified.add(key);
          }
        }
        timeline.push(row);
        if (timeline.length > input.limit) break;
      }
      if (scan.length <= limit) break;
      const last = scan.at(-1)!;
      before = { at: last.at, key: last.key };
    }
    const page = timeline.slice(0, input.limit);
    const store = new MemoryCueEpisodeStore(db);
    const cueCache = new Map<string, MemoryCueInvocationEntry[]>();
    const readCandidate = createRecallCandidateView(db, owner, host, people);
    const incomplete = (view: CueRecallSourceView) =>
      !view.sourceUnavailableReason && (!view.title || view.titleStatus === 'unavailable');

    let partial = false;
    const records: CueRecallPageResult['records'] = [];
    for (const row of page) {
      const threadTitle = threads.get(row.thread_id)?.title ?? '未命名对话';
      try {
        if (row.cue_id) {
          const key = JSON.stringify([row.thread_id, row.invocation_id]);
          let cues = cueCache.get(key);
          if (!cues) {
            const admitted =
              verified.has(key) ||
              (await admitCueInvocation({ threadId: row.thread_id, invocationId: row.invocation_id })).status === 200;
            cues = admitted
              ? projectInvocationCues(store.listByInvocation(owner, row.thread_id, row.invocation_id))
              : [];
            cueCache.set(key, cues);
          }
          const cue = cues.find((item) => item.cueId === row.cue_id);
          if (!cue) {
            partial = true;
            continue;
          }
          const { cueId, resolverFamily, sourceAnchor, sourceRevision, consumerCatId } = cue;
          let view: CueRecallSourceView | null;
          if (resolverFamily === 'cat_owned_seed') {
            view = { kind: resolverFamily, href: null, title: '猫的私有种子（正文仅该猫可读）' };
          } else if (sharedEvidence.has(resolverFamily)) {
            view = await readCandidate(sourceAnchor);
          } else if (resolverFamily === 'thread_overview' || resolverFamily === 'matter') {
            view = await host.readRecallCueMetadata({
              threadId: row.thread_id,
              invocationId: row.invocation_id,
              cueId,
              resolverFamily,
              sourceAnchor,
              sourceRevision,
              consumerCatId,
            });
          } else {
            view = await readOwnerCue(row.thread_id, cue, row.invocation_id);
          }
          view ??= { kind: resolverFamily, href: null, titleStatus: 'unavailable' };
          const { kind: _kind, ...visible } = view;
          partial ||= incomplete(view);
          records.push({
            threadId: row.thread_id,
            threadTitle,
            event: {
              id: row.key,
              catId: consumerCatId === 'legacy-unbound' ? undefined : consumerCatId,
              invocationId: row.invocation_id,
              cueId,
              sourceRevision,
              query: '',
              resolverFamily,
              timestamp: cue.presentedAt,
              source: cue.source ?? 'push',
              pushSurface: cue.pushSurface,
              cueStatus: cue.status,
              results: [{ ...visible, title: view.title ?? '', anchor: sourceAnchor, sourceType: resolverFamily }],
            },
          });
          continue;
        }

        const event =
          row.recall_id &&
          dispatchRecallEvent(db, {
            operation: 'recall.event',
            input: { recallId: row.recall_id, threadId: row.thread_id },
          });
        if (!event) {
          partial = true;
          continue;
        }
        const candidates = eventCandidates.parse(JSON.parse(event.candidates_json || '[]'));
        const consumed: unknown = JSON.parse(event.consumed_json || '[]');
        const consumedAnchors = new Set(
          Array.isArray(consumed)
            ? consumed.flatMap((entry) => (typeof entry?.anchor === 'string' ? [entry.anchor] : []))
            : [],
        );
        const status =
          event.result_status && statuses.has(event.result_status)
            ? event.result_status
            : event.result_count == null
              ? 'legacy_unknown'
              : event.result_count === 0
                ? 'no_results'
                : 'counted';
        const results: CueRecallPageResult['records'][number]['event']['results'] = [];
        for (let offset = 0; offset < candidates.length; offset += 4) {
          const batch = await Promise.all(
            candidates.slice(offset, offset + 4).map(async ({ anchor }) => {
              const view = await readCandidate(anchor);
              partial ||= incomplete(view);
              return {
                anchor,
                title: view.title ?? '',
                titleStatus: view.titleStatus,
                sourceType: view.kind,
                href: view.href,
                consumed: consumedAnchors.has(anchor),
              };
            }),
          );
          results.push(...batch);
        }
        records.push({
          threadId: row.thread_id,
          threadTitle,
          event: {
            id: event.recall_id,
            catId: event.cat_id || undefined,
            invocationId: event.invocation_id || undefined,
            sourceEventId: event.source_event_id ?? undefined,
            toolName: event.tool_name,
            query: event.query,
            mode: event.mode ?? undefined,
            scope: event.scope ?? undefined,
            timestamp: event.timestamp,
            source: event.source,
            pushSurface: event.push_surface ?? undefined,
            inspected: event.inspected === 1,
            consumedCount: consumedAnchors.size,
            ...(status !== 'legacy_unknown' && event.result_count != null ? { resultCount: event.result_count } : {}),
            resultStatus: status,
            results,
          },
        });
      } catch {
        partial = true;
      }
    }

    const replies: CueRecallPageResult['replies'] = [];
    const replyCursors: CueRecallPageResult['replyCursors'] = {};
    for (const threadId of new Set(page.map((row) => row.thread_id))) {
      try {
        const messages = await host.readRecallReplies({ threadId, limit: 500 });
        for (const message of messages) {
          const stream = message.extra?.stream;
          const invocationId = stream?.turnInvocationId ?? stream?.invocationId;
          if (message.catId && invocationId && message.timestamp !== undefined && !message.extra?.isExplicitPost) {
            replies.push({
              threadId,
              messageId: message.id,
              catId: message.catId,
              invocationId,
              parentInvocationId: stream?.invocationId,
              timestamp: message.timestamp,
            });
          }
        }
        replyCursors[threadId] =
          messages.length === 500
            ? (messages
                .flatMap((entry) => {
                  const timestamp = entry.timelineOrderAt ?? entry.timestamp;
                  return timestamp == null ? [] : [{ timestamp, messageId: entry.id }];
                })
                .sort(
                  (left, right) =>
                    left.timestamp - right.timestamp ||
                    (left.messageId < right.messageId ? -1 : left.messageId > right.messageId ? 1 : 0),
                )[0] ?? null)
            : null;
      } catch {
        partial = true;
      }
    }
    await source.assertCurrent();
    const last = page.at(-1);
    return cueRecallPageResultSchema.parse({
      days: Number(input.days),
      from,
      to,
      readStatus: partial ? 'partial' : 'ready',
      records,
      replies,
      replyCursors,
      next: timeline.length > input.limit && last ? { to, at: last.at, key: last.key } : null,
    });
  } catch {
    return unavailable;
  }
}

export async function dispatchCueRecallPageStats(
  db: Database.Database,
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent'>,
  owner: string,
  host: Pick<MemoryRecallPageSourcePort, 'listRecallThreads'>,
  value: unknown,
  now = Date.now,
) {
  const { input } = cueRecallPageStatsDispatchSchema.parse(value);
  const caller = await source.caller();
  if (caller.userId !== owner || caller.viewer.type !== 'user')
    return { status: 403, error: 'Owner required' } as const;
  await source.assertCurrent();
  const threads = await host.listRecallThreads();
  await source.assertCurrent();
  const days = Number(input.days);
  const to = now();
  const from = to - days * day;
  const rows = dispatchRecallStats(db, {
    operation: 'recall.stats',
    input: { threadIds: [...new Set(threads.map(({ id }) => id))], from, to },
  });
  return { days, from, to, rows };
}

async function readScopedThreadPage<Row>(
  limit: number,
  read: (size: number, last?: Row) => Row[],
  readable: ((row: Row) => Promise<boolean>) | undefined,
  assertCurrent: () => Promise<void>,
) {
  if (!readable) return read(limit);
  const visible: Row[] = [];
  let last: Row | undefined;
  while (visible.length < limit) {
    const page = read(16, last);
    const proved = await Promise.all(page.map(readable));
    await assertCurrent();
    visible.push(...page.filter((_row, index) => proved[index]).slice(0, limit - visible.length));
    if (page.length < 16) break;
    last = page.at(-1);
  }
  return visible;
}

export async function dispatchCueRecallThreadEvents(
  db: Database.Database,
  source: Pick<MemoryHostPorts['memorySource'], 'caller' | 'assertCurrent' | 'admitCueInvocation'>,
  host: RecallPageSources,
  people: Pick<MemoryPeopleLegacyReadPort, 'get'> | undefined,
  value: unknown,
  createOwnerView: (owner: string) => ReturnType<typeof createRecallCueSourceView>,
  requestScope?: { threadId: string; includeMatter: boolean },
) {
  const {
    input: { threadId, limit },
  } = cueRecallThreadEventsDispatchSchema.parse(value);
  try {
    const caller = await source.caller();
    if (requestScope && threadId !== requestScope.threadId) return { status: 403, error: 'Forbidden' } as const;
    const admission = caller.viewer.type === 'user' && (await host.admitRecallThreadEvents?.({ threadId }));
    if (!admission) return { status: 403, error: 'Forbidden' } as const;
    const { userId: owner } = caller;
    await source.assertCurrent();
    const { admitCueInvocation } = source;
    if (admission.shared && !admitCueInvocation)
      return { status: 503, error: 'Invocation resolver unavailable' } as const;
    const ownership = new Map<string, Promise<number>>();
    const invocationStatus =
      admission.shared && admitCueInvocation
        ? (invocationId: string | null) => {
            if (!invocationId) return Promise.resolve(404);
            let proof = ownership.get(invocationId);
            if (!proof) {
              proof = admitCueInvocation({ threadId, invocationId }).then(({ status }) => {
                if (status === 503) throw new Error('Invocation resolver unavailable');
                return status;
              });
              ownership.set(invocationId, proof);
            }
            return proof;
          }
        : undefined;
    const assertCurrent = () => source.assertCurrent();
    const includeMatter = Number(admission.includeMatter && (requestScope?.includeMatter ?? true));
    const recall = db.prepare<
      {
        threadId: string;
        after: number | null;
        rowid: number | null;
        size: number;
      },
      {
        rowid: number;
        recall_id: string;
        cat_id: string | null;
        invocation_id: string | null;
        source_event_id: string | null;
        tool_name: string;
        query: string;
        mode: string | null;
        scope: string | null;
        candidates_json: string | null;
        consumed_json: string | null;
        result_count: number | null;
        result_status: string | null;
        timestamp: number;
        source: string;
        push_surface: string | null;
        presented: number;
        inspected: number;
        outcome: string | null;
      }
    >(`SELECT rowid, recall_id, cat_id, invocation_id, source_event_id, tool_name, query, mode, scope,
      candidates_json, consumed_json, result_count, result_status, timestamp, source, push_surface, presented, inspected, outcome
      FROM recall_events WHERE thread_id = @threadId
        AND (@after IS NULL OR timestamp < @after OR (timestamp = @after AND rowid < @rowid))
      ORDER BY timestamp DESC, rowid DESC LIMIT @size`);
    const rows = await readScopedThreadPage<ReturnType<typeof recall.all>[number]>(
      limit,
      (size, last) => recall.all({ threadId, after: last?.timestamp ?? null, rowid: last?.rowid ?? null, size }),
      invocationStatus && (async ({ invocation_id }) => (await invocationStatus(invocation_id)) === 200),
      assertCurrent,
    );
    const invocations = db.prepare<
      {
        owner: string;
        threadId: string;
        includeMatter: number;
        after: number | null;
        key: string | null;
        size: number;
      },
      { invocation_id: string; occurred_at: number; has_event: number }
    >(
      `SELECT invocation_id, MAX(occurred_at) AS occurred_at,
         MAX(resolver_family = 'event') AS has_event FROM memory_cue_events
        WHERE owner_user_id = @owner AND thread_id = @threadId
        AND (@includeMatter = 1 OR resolver_family != 'matter')
        GROUP BY invocation_id
        HAVING @after IS NULL OR MAX(occurred_at) < @after OR (MAX(occurred_at) = @after AND invocation_id < @key)
        ORDER BY MAX(occurred_at) DESC, invocation_id DESC LIMIT @size`,
    );
    const historicalEventInvocations: string[] = [];
    const invocationIds = (
      await readScopedThreadPage<ReturnType<typeof invocations.all>[number]>(
        100,
        (size, last) =>
          invocations.all({
            owner,
            threadId,
            includeMatter,
            after: last?.occurred_at ?? null,
            key: last?.invocation_id ?? null,
            size,
          }),
        invocationStatus &&
          (async ({ invocation_id, has_event }) => {
            const status = await invocationStatus(invocation_id);
            // Older Events keep the persisted owner-scoped receipt, even after their invocation record has expired.
            if (status === 404 && has_event) historicalEventInvocations.push(invocation_id);
            return status === 200 || (status === 404 && has_event === 1);
          }),
        assertCurrent,
      )
    ).map(({ invocation_id }) => invocation_id);
    const cues = invocationIds.length
      ? db
          .prepare<
            Array<string | number>,
            Pick<
              MemoryCueInvocationEntry,
              'cueId' | 'resolverFamily' | 'sourceAnchor' | 'sourceRevision' | 'consumerCatId'
            > & { invocationId: string }
          >(`SELECT invocation_id AS invocationId, cue_id AS cueId,
      resolver_family AS resolverFamily, source_anchor AS sourceAnchor, source_revision AS sourceRevision,
      consumer_cat_id AS consumerCatId FROM memory_cue_events
      WHERE owner_user_id = ? AND thread_id = ? AND invocation_id IN (${invocationIds.map(() => '?').join(',')})
      AND (? = 1 OR resolver_family != 'matter')
      AND (resolver_family = 'event' OR invocation_id NOT IN (SELECT value FROM json_each(?)))
      GROUP BY invocation_id, cue_id, resolver_family, source_anchor, source_revision, consumer_cat_id
      ORDER BY MAX(occurred_at) DESC, invocation_id DESC, cue_id DESC LIMIT 200`)
          .all(owner, threadId, ...invocationIds, includeMatter, JSON.stringify(historicalEventInvocations))
      : [];

    const candidates = rows.map((row) => eventCandidates.parse(JSON.parse(row.candidates_json || '[]')));
    const anchors = [...new Set(candidates.flatMap((group) => group.map(({ anchor }) => anchor)))];
    const readCandidate = createRecallCandidateView(db, owner, host, people);
    const ordinary: Array<CueRecallSourceView & { anchor: string }> = [];
    for (let offset = 0; offset < anchors.length; offset += 4) {
      ordinary.push(
        ...(await Promise.all(
          anchors.slice(offset, offset + 4).map(async (anchor) => ({ ...(await readCandidate(anchor)), anchor })),
        )),
      );
    }
    const readOwnerCue = createOwnerView(owner);
    const sourceViews: Array<
      CueRecallSourceView & { anchor: string; invocationId?: string; cueId?: string; sourceRevision?: string }
    > = [...ordinary];
    for (let offset = 0; offset < cues.length; offset += 4) {
      sourceViews.push(
        ...(await Promise.all(
          cues.slice(offset, offset + 4).map(async (cue) => {
            const { invocationId, cueId, resolverFamily, consumerCatId, sourceRevision, sourceAnchor } = cue;
            let view: CueRecallSourceView | null;
            if (resolverFamily === 'cat_owned_seed') {
              view = { kind: resolverFamily, href: null, title: '猫的私有种子（正文仅该猫可读）' };
            } else if (sharedEvidence.has(resolverFamily)) {
              view = await readCandidate(sourceAnchor);
            } else if (resolverFamily === 'thread_overview' || resolverFamily === 'matter') {
              view = await host.readRecallCueMetadata({
                threadId,
                invocationId,
                cueId,
                resolverFamily,
                consumerCatId,
                sourceRevision,
                sourceAnchor,
              });
            } else {
              view = await readOwnerCue(threadId, cue, invocationId);
            }
            return {
              ...(view ?? { kind: resolverFamily, href: null as null, titleStatus: 'unavailable' as const }),
              anchor: sourceAnchor,
              invocationId,
              cueId,
              sourceRevision,
            };
          }),
        )),
      );
    }
    const byAnchor = new Map(ordinary.map((view) => [view.anchor, view]));
    const events = rows.map((row, index) => {
      const consumed = new Set(
        eventCandidates.parse(JSON.parse(row.consumed_json || '[]')).map(({ anchor }) => anchor),
      );
      const status =
        row.result_status && statuses.has(row.result_status)
          ? row.result_status
          : row.result_count == null
            ? 'legacy_unknown'
            : row.result_count === 0
              ? 'no_results'
              : 'counted';
      return {
        id: row.recall_id,
        catId: row.cat_id,
        invocationId: row.invocation_id,
        sourceEventId: row.source_event_id ?? undefined,
        consumedCount: consumed.size,
        toolName: row.tool_name,
        query: row.query,
        mode: row.mode ?? undefined,
        scope: row.scope ?? undefined,
        timestamp: row.timestamp,
        source: row.source,
        pushSurface: row.push_surface ?? undefined,
        presented: row.presented === 1,
        inspected: row.inspected === 1,
        outcome: row.outcome ?? (row.inspected === 1 ? 'used' : 'ignored'),
        ...(status !== 'legacy_unknown' && row.result_count != null ? { resultCount: row.result_count } : {}),
        resultStatus: status,
        results: candidates[index]!.map(({ anchor, docKind }) => {
          const view = byAnchor.get(anchor);
          return {
            anchor,
            title: view?.title ?? '',
            titleStatus: view?.titleStatus,
            href: view?.href ?? null,
            sourceType: view?.kind ?? docKind,
            consumed: consumed.has(anchor),
          };
        }),
      };
    });
    await source.assertCurrent();
    return cueRecallThreadEventsResponseSchema.parse({ events, cueInvocationIds: invocationIds, sourceViews });
  } catch {
    return { status: 503, error: 'Recall reader unavailable' } as const;
  }
}
