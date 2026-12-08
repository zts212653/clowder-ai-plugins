import {
  type CurationConfigInput,
  type CurationConfigResult,
  type CurationReadStatusResult,
  type CurationSetResult,
  type CurationSourcePort,
  type CurationStatusResult,
  curationDispatchSchema,
  curationScheduleInputSchema,
} from '@clowder-ai/plugin-memory-contract/curation';
import { maintainSummaryProjection } from '@clowder-ai/plugin-memory-contract/summary-writes';
import { LUNA_CURATION_PROMPT_VERSION } from '../curation/luna.js';
import { createCurationSchedule } from '../curation/schedule.js';
import type { openMemoryStorage } from '../open-memory-storage.js';

interface CurationOptions {
  storage: Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'runWrite'>;
  source: CurationSourcePort;
  owner: string;
  assertCurrent(): Promise<void>;
  now?: () => number;
}

type Preference = Pick<CurationConfigResult, 'enabled' | 'startedAt' | 'curatorCatId'>;

export function createCurationRuntime({ storage, source, owner, assertCurrent, now = Date.now }: CurationOptions) {
  let preferenceUpdate = Promise.resolve();
  const assertScheduled = async () => { await source.scheduleScope(); };
  const scheduler = createCurationSchedule({ storage, source, owner, assertCurrent: assertScheduled, now });

  const normalize = (value: Awaited<ReturnType<CurationSourcePort['readPreference']>>): Preference => ({
    enabled: value.stored?.enabled ?? value.defaultEnabled,
    startedAt: value.stored?.startedAt && value.stored.startedAt > 0 ? value.stored.startedAt : null,
    curatorCatId: value.stored?.curatorCatId?.trim() || value.defaultCuratorCatId,
  });

  async function config(value?: Preference): Promise<CurationConfigResult> {
    const preference = value ?? normalize(await source.readPreference());
    const [member, systemThreadId] = await Promise.all([
      source.describeMember({ catId: preference.curatorCatId }),
      source.operationsThread({ ensure: false }),
    ]);
    return { ...preference, modelLabel: member.modelLabel, systemThreadId };
  }

  function save(input: CurationConfigInput, onlyIfUninitialized = false) {
    const next = preferenceUpdate.then(async () => {
      const previous = await source.readPreference();
      const current = normalize(previous);
      if (onlyIfUninitialized && (!current.enabled || current.startedAt !== null)) return current;
      const assertAuthorized = onlyIfUninitialized ? assertScheduled : assertCurrent;
      await assertAuthorized();
      if (input.enabled) await source.operationsThread({ ensure: true });
      if (input.enabled && current.startedAt === null) {
        await storage.runWrite(async () => {
          await assertAuthorized();
          maintainSummaryProjection(storage.db, owner, { kind: 'reset' });
        });
      }
      const startedAt = current.startedAt ?? (input.enabled ? now() : null);
      const curatorCatId = input.curatorCatId ?? previous.stored?.curatorCatId;
      await source.writePreference({
        enabled: input.enabled,
        ...(startedAt !== null ? { startedAt } : {}),
        ...(curatorCatId ? { curatorCatId } : {}),
      });
      return normalize(await source.readPreference());
    });
    preferenceUpdate = next.then(() => {}, () => {});
    return next;
  }

  async function set(input: CurationConfigInput): Promise<CurationSetResult> {
    try {
      if (input.curatorCatId && !(await source.describeMember({ catId: input.curatorCatId })).curationAvailable)
        return { status: 400, error: 'Unavailable curation member', code: 'CURATION_MEMBER_UNAVAILABLE' };
      return await config(await save(input));
    } catch {
      return { status: 503, error: 'Curation setting could not be saved' };
    }
  }

  async function status(): Promise<CurationReadStatusResult> {
    try {
      const [threads, setting] = await Promise.all([source.listThreads(), config()]);
      const titles = new Map(threads.map((thread) => [thread.id, thread.title]));
      const rows = storage.db.prepare(
        `SELECT id, thread_id AS threadId, summary, model_id AS modelId,
          message_count AS messageCount, generated_at AS generatedAt FROM summary_segments
          WHERE prompt_version=? AND thread_id IN (SELECT value FROM json_each(?))
          AND generated_at>=? ORDER BY generated_at DESC,id DESC LIMIT 50`,
      ).all(
        LUNA_CURATION_PROMPT_VERSION,
        JSON.stringify([...titles.keys()]),
        new Date(now() - 7 * 86_400_000).toISOString(),
      ) as Omit<CurationStatusResult['entries'][number], 'title'>[];
      const entries = [];
      for (const row of rows) {
        const sources = [...new Set([...row.summary.matchAll(/（来源：([^）]+)）/g)]
          .flatMap((match) => match[1].split('，').map((reference) => reference.split('#')[1])))];
        if (!sources.length || sources.some((messageId) => !messageId)) continue;
        const visible = await Promise.all(sources.map((messageId) => source.hasStatusSource({
          threadId: row.threadId,
          messageId,
        })));
        if (visible.every(Boolean)) entries.push({ ...row, title: titles.get(row.threadId)! });
      }
      await assertCurrent();
      return { ...setting, entries };
    } catch {
      return { status: 503, error: 'Recent curation unavailable' };
    }
  }

  return {
    async dispatch(value: unknown) {
      const request = curationDispatchSchema.parse(value);
      await assertCurrent();
      switch (request.operation) {
        case 'curation.config.get':
          return config();
        case 'curation.config.set':
          return set(request.input);
        case 'curation.status':
          return status();
      }
    },
    async runScheduled(value: unknown, signal?: AbortSignal) {
      const { kind } = curationScheduleInputSchema.parse(value);
      const { timeZone } = await source.scheduleScope();
      signal?.throwIfAborted();
      let preference = normalize(await source.readPreference());
      if (!preference.enabled) return { processed: 0 };
      if (preference.startedAt === null) preference = await save({ enabled: true }, true);
      if (!preference.enabled) return { processed: 0 };
      return scheduler.run(kind, preference, timeZone, signal);
    },
  };
}
