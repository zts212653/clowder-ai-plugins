import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type CurationConfigInput,
  type CurationConfigResult,
  type CurationReadStatusResult,
  type CurationSetResult,
  type CurationStatusResult,
  curationDispatchSchema,
  curationScheduleInputSchema,
} from '@clowder-ai/plugin-memory-contract/curation';
import { maintainSummaryProjection } from '@clowder-ai/plugin-memory-contract/summary-writes';
import type { PluginScheduledActionContext } from '@clowder-ai/plugin-sdk';
import { z } from 'zod';
import type { CurationRuntimeSource } from '../curation/history-source.js';
import { LUNA_CURATION_PROMPT_VERSION } from '../curation/luna.js';
import { createCurationSchedule } from '../curation/schedule.js';
import type { openMemoryStorage } from '../open-memory-storage.js';

interface CurationOptions {
  storage: Pick<Awaited<ReturnType<typeof openMemoryStorage>>, 'db' | 'runWrite'>;
  source: CurationRuntimeSource;
  owner: string;
  assertCurrent(): Promise<void>;

  now?: () => number;
  legacyProjectRoot?: string;
  defaults?: { enabled: boolean; curatorCatId: string };
}

type Preference = Pick<CurationConfigResult, 'enabled' | 'startedAt' | 'curatorCatId'>;
type PreferenceRow = { enabled: number | null; started_at: number | null; curator_cat_id: string | null };
const legacyPreferences = z.object({
  memoryCuration: z.object({
    enabled: z.boolean().optional(),
    startedAt: z.number().positive().optional(),
    curatorCatId: z.string().trim().min(1).optional(),
  }).optional(),
});

function readLegacyPreference(root: string) {
  const directory = join(root, '.cat-cafe');
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return undefined;
  const path = join(directory, 'user-preferences.json');
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return undefined;
  try {
    const decoded: unknown = JSON.parse(readFileSync(path, 'utf8'));
    const parsed = legacyPreferences.safeParse(decoded);
    return parsed.success ? parsed.data.memoryCuration : undefined;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

export function createCurationRuntime({
  storage, source, owner, assertCurrent, now = Date.now, legacyProjectRoot,
  defaults = {
    enabled: process.env.F102_ABSTRACTIVE === 'on',
    curatorCatId: process.env.F321_CURATOR_CAT_ID?.trim() || 'codex6-luna',
  },
}: CurationOptions) {
  const { db } = storage;
  db.exec(`CREATE TABLE IF NOT EXISTS curation_preferences (
    owner_user_id TEXT PRIMARY KEY,
    enabled INTEGER,
    started_at INTEGER,
    curator_cat_id TEXT
  )`);
  const read = db.prepare<[string], PreferenceRow>(
    'SELECT enabled, started_at, curator_cat_id FROM curation_preferences WHERE owner_user_id = ?',
  );
  const write = db.prepare(`INSERT INTO curation_preferences (owner_user_id, enabled, started_at, curator_cat_id)
    VALUES (?, ?, ?, ?) ON CONFLICT(owner_user_id) DO UPDATE SET enabled = excluded.enabled,
    started_at = excluded.started_at, curator_cat_id = excluded.curator_cat_id`);
  if (legacyProjectRoot && !read.get(owner)) {
    const legacy = readLegacyPreference(legacyProjectRoot);
    if (legacy) {
      write.run(owner, legacy.enabled === undefined ? null : Number(legacy.enabled),
        legacy.startedAt ?? null, legacy.curatorCatId ?? null);
    }
  }
  const normalize = (stored = read.get(owner)): Preference => ({
    enabled: stored?.enabled == null ? defaults.enabled : stored.enabled === 1,
    startedAt: stored?.started_at ?? null,
    curatorCatId: stored?.curator_cat_id ?? defaults.curatorCatId,
  });
  const scheduler = createCurationSchedule({
    storage, source, owner, now, isEnabled: () => normalize().enabled,
  });

  async function config(value?: Preference): Promise<CurationConfigResult> {
    const preference = value ?? normalize();
    const [member, systemThreadId] = await Promise.all([
      source.describeMember({ catId: preference.curatorCatId }),
      source.operationsThread({ ensure: false }),
    ]);
    return { ...preference, modelLabel: member.modelLabel, systemThreadId };
  }

  function save(input: CurationConfigInput, scheduled?: { readonly signal: AbortSignal }) {
    const assertAuthorized = scheduled ? async () => scheduled.signal.throwIfAborted() : assertCurrent;
    return storage.runWrite(async () => {
      await assertAuthorized();
      const previous = read.get(owner);
      const current = normalize(previous);
      if (scheduled && (!current.enabled || current.startedAt !== null)) return current;
      if (input.enabled) await source.operationsThread({ ensure: true });
      await assertAuthorized();
      return db.transaction(() => {
        if (input.enabled && current.startedAt === null) maintainSummaryProjection(db, owner, { kind: 'reset' });
        write.run(owner, Number(input.enabled), current.startedAt ?? (input.enabled ? now() : null),
          input.curatorCatId ?? previous?.curator_cat_id ?? null);
        return normalize();
      }).immediate();
    });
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
      const [threads, setting] = await Promise.all([source.listThreads('status'), config()]);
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
    enabled: () => normalize().enabled,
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
    async runScheduled(value: unknown, occurrence?: PluginScheduledActionContext) {
      const { kind } = curationScheduleInputSchema.parse(value);
      if (!occurrence) throw new Error('schedule_required');
      const { signal } = occurrence;
      signal.throwIfAborted();
      let preference = normalize();
      if (!preference.enabled) return { processed: 0 };
      if (preference.startedAt === null) preference = await save({ enabled: true }, occurrence);
      if (!preference.enabled) return { processed: 0 };
      return scheduler.run(kind, preference, occurrence);
    },
  };
}
