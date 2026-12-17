import type { StorageHost } from './host.js';
import {
  DEFAULT_OWNER_ID,
  IDENTITY_ID,
  PlansError,
  parseIsoTime,
  type EscalationLevel,
  type PatrolBook,
  type PatrolEntry,
  type Plan,
  type PlansBook,
  type Step,
  type WaitingState,
} from './model.js';

const MAX_CAS_ATTEMPTS = 8;
const OWNER_INDEX_KEY = 'plans:owners:v1';

function bookKey(ownerId: string): string {
  const safe = ownerId.trim() || DEFAULT_OWNER_ID;
  return `plans:book:v1:${safe}`;
}

function patrolKey(ownerId: string): string {
  const safe = ownerId.trim() || DEFAULT_OWNER_ID;
  return `plans:patrol:v2:${safe}`;
}

function backupKey(ownerId: string, stamp: string): string {
  const safe = ownerId.trim() || DEFAULT_OWNER_ID;
  return `plans:backup:v1:${safe}:${stamp}`;
}

function emptyBook(now: number): PlansBook {
  return { schemaVersion: 2, updatedAt: now, plans: [] };
}

function emptyPatrolBook(now: number): PatrolBook {
  return { version: 1, updatedAt: now, entries: {} };
}

interface LegacyStoredPlan extends Omit<Plan, 'createdBy' | 'waiting'> {
  readonly createdBy?: string;
  readonly suspended?: boolean;
  readonly resumeAt?: string;
  readonly lastRemindedAt?: number;
  readonly waiting?: Omit<WaitingState, 'seq'> & { readonly seq?: number };
}

export interface V2MigrationReport {
  readonly ownersMigrated: number;
  readonly plansMigrated: number;
  readonly doingSuspendedScheduled: number;
  readonly doingSuspendedIndefinite: number;
  readonly laterSuspendedCleaned: number;
  readonly createdByBackfilled: number;
  readonly assigneesBackfilled: number;
  readonly waitingNormalized: number;
  readonly patrolBaselinesSeeded: number;
}

interface PlanMigrationOutcome {
  readonly plan: Plan;
  readonly changed: boolean;
  readonly doingSuspendedScheduled: boolean;
  readonly doingSuspendedIndefinite: boolean;
  readonly laterSuspendedCleaned: boolean;
  readonly createdByBackfilled: boolean;
  readonly assigneeBackfilled: boolean;
  readonly waitingNormalized: boolean;
  readonly seedRoundKey?: string;
}

export function migratePlanV1ToV2(raw: LegacyStoredPlan, now: number): PlanMigrationOutcome {
  const trail: Step[] = Array.isArray(raw.trail) ? [...raw.trail] : [];
  const notedStep = trail.find((s) => s?.what === 'noted' || s?.what === 'imported');
  const startedStep = [...trail].reverse().find((s) => s?.what === 'started');
  const suspendedStep = [...trail].reverse().find((s) => s?.what === 'suspended');

  let changed = false;
  let doingSuspendedScheduled = false;
  let doingSuspendedIndefinite = false;
  let laterSuspendedCleaned = false;
  let createdByBackfilled = false;
  let assigneeBackfilled = false;
  let waitingNormalized = false;

  // 1. Backfill immutable `createdBy`.
  let createdBy = typeof raw.createdBy === 'string' ? raw.createdBy.trim() : '';
  if (!createdBy) {
    createdBy = notedStep?.by?.trim() || trail[0]?.by?.trim() || DEFAULT_OWNER_ID;
    createdByBackfilled = true;
    changed = true;
  }

  // 2. Backfill explicit `assignee` on `doing` plans.
  let assignee = raw.assignee;
  if (raw.state === 'doing' && !assignee) {
    const inferred =
      startedStep?.assignee ??
      (startedStep?.by && startedStep.by !== DEFAULT_OWNER_ID && startedStep.by !== IDENTITY_ID
        ? startedStep.by
        : undefined);
    if (inferred) {
      assignee = inferred;
      assigneeBackfilled = true;
      changed = true;
    }
  }

  let state = raw.state;
  let atThreadId = raw.atThreadId;
  let when = raw.when;
  let dispatch = raw.dispatch;
  let rawWaiting = raw.waiting;
  let waitSeq = raw.waitSeq;

  // 3. Eliminate legacy `suspended` & `resumeAt` overlay states.
  if (raw.suspended !== undefined || raw.resumeAt !== undefined) {
    const wasSuspended = Boolean(raw.suspended);
    const rawResumeAt = typeof raw.resumeAt === 'string' ? raw.resumeAt.trim() : '';
    const resumeMs = parseIsoTime(rawResumeAt);
    const holdWhy = suspendedStep?.why?.trim();

    if (state === 'doing' && wasSuspended) {
      const oldAt = atThreadId;
      const oldAssignee = assignee ?? startedStep?.assignee;
      state = 'later';
      atThreadId = undefined;
      rawWaiting = undefined;

      if (resumeMs !== undefined && rawResumeAt) {
        when = rawResumeAt;
        if (!dispatch && oldAt) {
          dispatch = {
            mode: 'existing',
            threadId: oldAt,
            ...(oldAssignee ? { member: oldAssignee } : {}),
          };
        }
        trail.push({
          at: now,
          by: IDENTITY_ID,
          what: 'reopened',
          why: holdWhy ? `迁移定时暂挂为定时规划：${holdWhy}` : '迁移定时暂挂为定时规划',
        });
        doingSuspendedScheduled = true;
      } else {
        dispatch = undefined;
        const existingWhen = parseIsoTime(when);
        if (existingWhen !== undefined && existingWhen <= now) {
          when = undefined;
        }
        trail.push({
          at: now,
          by: IDENTITY_ID,
          what: 'reopened',
          why: holdWhy ? `迁移无期限暂挂退回规划：${holdWhy}` : '迁移无期限暂挂退回规划',
        });
        doingSuspendedIndefinite = true;
      }
      changed = true;
    } else if (state === 'later' && wasSuspended) {
      if (resumeMs !== undefined && rawResumeAt && !when) {
        when = rawResumeAt;
      } else if (resumeMs === undefined && dispatch) {
        dispatch = undefined;
      }
      laterSuspendedCleaned = true;
      changed = true;
    } else {
      changed = true;
    }
  }

  if (raw.lastRemindedAt !== undefined) {
    changed = true;
  }

  // 4. Normalize active `waiting` with monotonic `seq`.
  let waiting: WaitingState | undefined;
  if (state === 'doing' && rawWaiting) {
    const waitStep = [...trail]
      .reverse()
      .find((s) => s?.what === 'waiting' && s.at === rawWaiting!.since && s.waitingOn === rawWaiting!.on);
    const seq =
      typeof rawWaiting.seq === 'number' && Number.isFinite(rawWaiting.seq) && rawWaiting.seq >= 1
        ? Math.floor(rawWaiting.seq)
        : Math.max(1, typeof waitSeq === 'number' && waitSeq >= 1 ? Math.floor(waitSeq) : 1);
    const where = rawWaiting.where ?? (rawWaiting.seq === undefined ? waitStep?.where : undefined);
    if (rawWaiting.seq !== seq || waitSeq !== seq || rawWaiting.where !== where) {
      waitingNormalized = true;
      changed = true;
    }
    waitSeq = seq;
    waiting = {
      on: rawWaiting.on,
      why: rawWaiting.why,
      since: rawWaiting.since,
      seq,
      ...(rawWaiting.until !== undefined ? { until: rawWaiting.until } : {}),
      ...(where ? { where } : {}),
    };
  } else if (rawWaiting !== undefined) {
    // Non-doing plan must not carry active waiting.
    changed = true;
  }

  const migrated: Plan = {
    id: raw.id,
    title: raw.title,
    state,
    createdBy,
    ...(raw.homeThreadId ? { homeThreadId: raw.homeThreadId } : {}),
    ...(atThreadId ? { atThreadId } : {}),
    ...(raw.projectPath ? { projectPath: raw.projectPath } : {}),
    from: raw.from ?? {},
    ...(assignee ? { assignee } : {}),
    ...(dispatch ? { dispatch } : {}),
    ...(raw.pinned ? { pinned: true } : {}),
    ...(raw.description ? { description: raw.description } : {}),
    ...(raw.trigger ? { trigger: raw.trigger } : {}),
    ...(when ? { when } : {}),
    ...(raw.dependencies ? { dependencies: raw.dependencies } : {}),
    ...(waiting ? { waiting } : {}),
    ...(waitSeq !== undefined ? { waitSeq } : {}),
    ...(raw.acceptance ? { acceptance: raw.acceptance } : {}),
    ...(raw.statement ? { statement: raw.statement } : {}),
    ...(raw.legacy ? { legacy: raw.legacy } : {}),
    ...(raw.pendingStartClaimId && state === 'doing'
      ? { pendingStartClaimId: raw.pendingStartClaimId }
      : {}),
    trail,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  };

  const seedRoundKey =
    changed && state === 'doing'
      ? waiting
        ? `wait:${waiting.seq}`
        : `work:${startedStep?.at ?? trail[0]?.at ?? raw.createdAt}:0`
      : undefined;

  return {
    plan: migrated,
    changed,
    doingSuspendedScheduled,
    doingSuspendedIndefinite,
    laterSuspendedCleaned,
    createdByBackfilled,
    assigneeBackfilled,
    waitingNormalized,
    ...(seedRoundKey ? { seedRoundKey } : {}),
  };
}

function parseBook(raw: unknown, now: number): { readonly book: PlansBook; readonly needsMigration: boolean } {
  if (!raw || typeof raw !== 'object') return { book: emptyBook(now), needsMigration: false };
  const candidate = raw as { schemaVersion?: unknown; updatedAt?: unknown; plans?: unknown };
  if (!Array.isArray(candidate.plans)) return { book: emptyBook(now), needsMigration: false };
  const rawSchemaVersion = candidate.schemaVersion;
  let anyPlanChanged = false;
  const normalizedPlans = (candidate.plans as LegacyStoredPlan[]).map((plan) => {
    const out = migratePlanV1ToV2(plan, now);
    if (out.changed) anyPlanChanged = true;
    return out.plan;
  });
  return {
    book: {
      schemaVersion: 2,
      updatedAt: typeof candidate.updatedAt === 'number' ? candidate.updatedAt : now,
      plans: normalizedPlans,
    },
    needsMigration: rawSchemaVersion !== 2 || anyPlanChanged,
  };
}

function parsePatrolBook(raw: unknown, now: number): PatrolBook {
  if (!raw || typeof raw !== 'object') return emptyPatrolBook(now);
  const candidate = raw as Partial<PatrolBook>;
  if (!candidate.entries || typeof candidate.entries !== 'object') return emptyPatrolBook(now);
  const entries: Record<string, PatrolEntry> = {};
  for (const [id, entry] of Object.entries(candidate.entries)) {
    if (
      !entry ||
      typeof entry.roundKey !== 'string' ||
      typeof entry.level !== 'number' ||
      typeof entry.lastAt !== 'number'
    ) {
      continue;
    }
    entries[id] = {
      roundKey: entry.roundKey,
      level: Math.max(0, Math.min(4, Math.floor(entry.level))) as EscalationLevel,
      lastAt: entry.lastAt,
      ...(typeof entry.where === 'string' ? { where: entry.where } : {}),
      ...(typeof entry.baselineAt === 'number' && Number.isFinite(entry.baselineAt)
        ? { baselineAt: entry.baselineAt }
        : {}),
    };
  }
  return {
    version: 1,
    updatedAt: typeof candidate.updatedAt === 'number' ? candidate.updatedAt : now,
    entries,
  };
}

function parseOwnerList(raw: unknown): string[] {
  if (!raw || typeof raw !== 'object') return [];
  const candidate = raw as { owners?: unknown };
  if (!Array.isArray(candidate.owners)) return [];
  return candidate.owners.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

export class PlansStore {
  readonly #storage: StorageHost;
  readonly #now: () => number;

  constructor(storage: StorageHost, now: () => number = () => Date.now()) {
    this.#storage = storage;
    this.#now = now;
  }

  async listOwners(): Promise<string[]> {
    const entry = await this.#storage.get(OWNER_INDEX_KEY);
    return parseOwnerList(entry?.value);
  }

  async #registerOwner(ownerId: string): Promise<void> {
    const normalized = ownerId.trim() || DEFAULT_OWNER_ID;
    for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
      const entry = await this.#storage.get(OWNER_INDEX_KEY);
      const owners = parseOwnerList(entry?.value);
      if (owners.includes(normalized)) return;
      const next = { owners: [...owners, normalized], updatedAt: this.#now() };
      const res = await this.#storage.compareAndSet(
        OWNER_INDEX_KEY,
        entry ? entry.revision : null,
        next,
      );
      if (res.applied) return;
    }
  }

  async read(ownerId: string): Promise<PlansBook> {
    const entry = await this.#storage.get(bookKey(ownerId));
    return parseBook(entry?.value, this.#now()).book;
  }

  async mutate<T>(
    ownerId: string,
    updater: (
      book: PlansBook,
    ) => { readonly book: PlansBook; readonly result: T } | Promise<{ readonly book: PlansBook; readonly result: T }>,
  ): Promise<T> {
    const key = bookKey(ownerId);
    for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
      const entry = await this.#storage.get(key);
      const { book: current } = parseBook(entry?.value, this.#now());
      const { book: nextBook, result } = await updater(current);
      const stamped: PlansBook = {
        schemaVersion: 2,
        updatedAt: this.#now(),
        plans: nextBook.plans,
      };
      const res = await this.#storage.compareAndSet(key, entry ? entry.revision : null, stamped);
      if (res.applied) {
        await this.#registerOwner(ownerId);
        return result;
      }
    }
    throw new PlansError(409, '规划状态并发更新冲突，请重试');
  }

  async readPatrol(ownerId: string): Promise<PatrolBook> {
    const entry = await this.#storage.get(patrolKey(ownerId));
    return parsePatrolBook(entry?.value, this.#now());
  }

  async mutatePatrol<T>(
    ownerId: string,
    updater: (entries: Readonly<Record<string, PatrolEntry>>) => {
      readonly entries: Record<string, PatrolEntry>;
      readonly changed: boolean;
      readonly result: T;
    },
  ): Promise<T> {
    const key = patrolKey(ownerId);
    for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
      const entry = await this.#storage.get(key);
      const current = parsePatrolBook(entry?.value, this.#now());
      const { entries: nextEntries, changed, result } = updater(current.entries);
      if (!changed) return result;
      const stamped: PatrolBook = {
        version: 1,
        updatedAt: this.#now(),
        entries: nextEntries,
      };
      const res = await this.#storage.compareAndSet(key, entry ? entry.revision : null, stamped);
      if (res.applied) return result;
    }
    throw new PlansError(409, '巡检状态并发更新冲突，请重试');
  }

  async deletePatrolEntry(ownerId: string, planId: string): Promise<void> {
    await this.mutatePatrol(ownerId, (entries) => {
      if (!(planId in entries)) return { entries: { ...entries }, changed: false, result: undefined };
      const next = { ...entries };
      delete next[planId];
      return { entries: next, changed: true, result: undefined };
    });
  }

  /**
   * Idempotent startup migration from v1 books to v2.
   * Snapshots every pre-migration book under `plans:backup:v1:<owner>:<timestamp>` before CAS-updating,
   * then seeds patrol baseline entries so active `doing` plans escalate cleanly from tier 1 without bursts.
   */
  async migrateAllOwnersOnStart(): Promise<V2MigrationReport> {
    const now = this.#now();
    const owners = await this.listOwners();
    let ownersMigrated = 0;
    let plansMigrated = 0;
    let doingSuspendedScheduled = 0;
    let doingSuspendedIndefinite = 0;
    let laterSuspendedCleaned = 0;
    let createdByBackfilled = 0;
    let assigneesBackfilled = 0;
    let waitingNormalized = 0;
    let patrolBaselinesSeeded = 0;

    for (const ownerId of owners) {
      const key = bookKey(ownerId);
      const rawEntry = await this.#storage.get(key);
      if (!rawEntry?.value || typeof rawEntry.value !== 'object') continue;
      const rawObj = rawEntry.value as { schemaVersion?: unknown; plans?: unknown };
      if (!Array.isArray(rawObj.plans)) continue;

      const outcomes = (rawObj.plans as LegacyStoredPlan[]).map((p) => migratePlanV1ToV2(p, now));
      const anyChanged = rawObj.schemaVersion !== 2 || outcomes.some((o) => o.changed);
      if (!anyChanged) continue;

      // Best-effort pre-write backup snapshot in plugin storage.
      const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
      await this.#storage.compareAndSet(backupKey(ownerId, stamp), null, rawEntry.value).catch(() => {});

      const stamped: PlansBook = {
        schemaVersion: 2,
        updatedAt: now,
        plans: outcomes.map((o) => o.plan),
      };
      const applied = await this.#storage.compareAndSet(key, rawEntry.revision, stamped);
      if (!applied.applied) continue;

      ownersMigrated += 1;
      const toSeed: Array<{ readonly id: string; readonly roundKey: string }> = [];
      for (const o of outcomes) {
        if (o.changed) plansMigrated += 1;
        if (o.doingSuspendedScheduled) doingSuspendedScheduled += 1;
        if (o.doingSuspendedIndefinite) doingSuspendedIndefinite += 1;
        if (o.laterSuspendedCleaned) laterSuspendedCleaned += 1;
        if (o.createdByBackfilled) createdByBackfilled += 1;
        if (o.assigneeBackfilled) assigneesBackfilled += 1;
        if (o.waitingNormalized) waitingNormalized += 1;
        if (o.seedRoundKey) toSeed.push({ id: o.plan.id, roundKey: o.seedRoundKey });
      }

      if (toSeed.length > 0) {
        const seeded = await this.mutatePatrol(ownerId, (entries) => {
          const next = { ...entries };
          let count = 0;
          for (const item of toSeed) {
            if (!next[item.id]) {
              next[item.id] = {
                roundKey: item.roundKey,
                level: 0,
                lastAt: now,
                baselineAt: now,
              };
              count += 1;
            }
          }
          return { entries: next, changed: count > 0, result: count };
        });
        patrolBaselinesSeeded += seeded;
      }
    }

    return {
      ownersMigrated,
      plansMigrated,
      doingSuspendedScheduled,
      doingSuspendedIndefinite,
      laterSuspendedCleaned,
      createdByBackfilled,
      assigneesBackfilled,
      waitingNormalized,
      patrolBaselinesSeeded,
    };
  }
}
