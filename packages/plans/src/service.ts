import { randomBytes } from 'node:crypto';
import {
  checkAcceptance,
  guardOwnerItems,
  unmetAcceptance,
  withAcceptance,
  type AcceptanceCheckInput,
  type AcceptanceItemInput,
} from './acceptance.js';
import { planRefs, prerequisitePath, unmetPrerequisites, withPrerequisites } from './dependencies.js';
import {
  memberRecordId,
  type MemberSummary,
  type MessageDraftPayload,
  type ModuleHost,
  type ThreadSummary,
} from './host.js';
import {
  DEFAULT_CONFIG,
  DEFAULT_OWNER_ID,
  IDENTITY_ID,
  OPEN_STATES,
  PlansError,
  deriveHandler,
  parseIsoTime,
  type AcceptanceItem,
  type DispatchArrangement,
  type DocumentSource,
  type EscalationLevel,
  type LegacyBacklogItem,
  type PatrolEntry,
  type Plan,
  type PlanState,
  type PlansConfig,
  type Step,
  type WaitingState,
} from './model.js';
import { PlansStore, type V2MigrationReport } from './store.js';

export interface ServiceActor {
  readonly ownerId: string;
  readonly actorId: string;
  readonly isOwner: boolean;
  readonly threadId?: string;
  readonly messageId?: string;
}

export interface NotePlanInput {
  readonly title: string;
  readonly state?: 'later' | 'doing';
  readonly threadId?: string;
  readonly at?: string;
  readonly message?: string;
  readonly doc?: DocumentSource;
  readonly description?: string;
  readonly trigger?: string;
  readonly when?: string;
  readonly dependencies?: string;
  readonly prerequisites?: readonly string[];
  readonly dispatch?: DispatchArrangement;
  readonly acceptance?: readonly AcceptanceItemInput[];
  readonly statement?: string;
  readonly assignee?: string;
}

export interface ListPlansFilter {
  readonly closed?: boolean;
  readonly state?: PlanState;
  readonly threadId?: string;
  readonly projectPath?: string;
  readonly query?: string;
}

export interface SetPlanInput {
  readonly id: string;
  readonly title?: string;
  readonly state?: PlanState;
  readonly at?: string;
  readonly threadId?: string;
  readonly message?: string;
  readonly doc?: DocumentSource | null;
  readonly description?: string;
  readonly trigger?: string;
  readonly when?: string;
  readonly dependencies?: string;
  readonly prerequisites?: readonly string[];
  readonly pinned?: boolean;
  readonly dispatch?: DispatchArrangement | null;
  readonly waiting?: {
    readonly on: string;
    readonly why: string;
    readonly until?: string;
    readonly where?: string;
  } | null;
  readonly acceptance?: readonly AcceptanceItemInput[] | null;
  readonly check?: AcceptanceCheckInput;
  readonly statement?: string;
  readonly member?: string;
  readonly where?: string;
  readonly why?: string;
}

export interface StartPlanInput {
  readonly id: string;
  readonly threadId?: string;
  readonly title?: string;
  readonly member?: string;
  readonly projectPath?: string;
  readonly note?: string;
}

export interface LegacyImportResult {
  readonly total: number;
  readonly imported: number;
  readonly skippedDuplicates: number;
  readonly withLegacyProjectId: number;
  readonly importedIds: readonly string[];
}

export interface LegacyImportStatus {
  readonly importedCount: number;
  readonly withLegacyProjectIdCount: number;
  readonly openImportedCount: number;
  readonly lastImportedAt?: number;
}

export interface TickEscalationEvent {
  readonly planId: string;
  readonly level: EscalationLevel;
  readonly target: string;
}

export interface TickSummary {
  readonly ownersChecked: number;
  readonly autoStarted: readonly string[];
  readonly reminded: readonly string[];
  readonly escalated: readonly TickEscalationEvent[];
}

function generateId(prefix: 'plan' | 'acc'): string {
  const timePart = Date.now().toString(36);
  const randPart = randomBytes(4).toString('hex');
  return `${prefix}_${timePart}${randPart}`;
}

function normalizeMemberId(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().replace(/^@/, '');
  return trimmed || undefined;
}

function normalizeText(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function toTimestamp(value: number | string | undefined): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') return parseIsoTime(value);
  return undefined;
}

function threadProjectRef(thread: ThreadSummary | null | undefined): string | undefined {
  return normalizeText(thread?.projectRef ?? thread?.projectPath ?? undefined);
}

function buildTextDraft(text: string, elementId: string): MessageDraftPayload {
  return {
    provenance: { epistemicStatus: 'observation' },
    elements: [
      {
        elementId,
        kind: 'text',
        payload: { text },
      },
    ],
  };
}

export function resolveCanonicalMemberId(
  raw: string | undefined,
  members?: ReadonlyMap<string, MemberSummary>,
): string | undefined {
  const normalized = normalizeMemberId(raw);
  if (!normalized) return undefined;
  if (!members || members.size === 0) return normalized;
  if (members.has(normalized)) return normalized;
  for (const member of members.values()) {
    if (
      memberRecordId(member) === normalized ||
      member.handle?.replace(/^@/, '') === normalized ||
      member.nickname === normalized ||
      member.name === normalized ||
      member.displayName === normalized
    ) {
      return memberRecordId(member) ?? normalized;
    }
  }
  return normalized;
}

function effectiveAutoStartAssignee(
  plan: Plan,
  members?: ReadonlyMap<string, MemberSummary>,
): string | undefined {
  return (
    resolveCanonicalMemberId(plan.dispatch?.member, members) ??
    resolveCanonicalMemberId(plan.assignee, members)
  );
}

function mergeMemberSummary(
  existing: MemberSummary | undefined,
  fresh: MemberSummary,
): MemberSummary {
  if (!existing) return fresh;
  return {
    ...existing,
    ...(fresh.catId !== undefined ? { catId: fresh.catId } : {}),
    ...(fresh.id !== undefined ? { id: fresh.id } : {}),
    ...(fresh.name !== undefined ? { name: fresh.name } : {}),
    ...(fresh.displayName !== undefined ? { displayName: fresh.displayName } : {}),
    ...(fresh.nickname !== undefined ? { nickname: fresh.nickname } : {}),
    ...(fresh.handle !== undefined ? { handle: fresh.handle } : {}),
    ...(fresh.defaultModel !== undefined ? { defaultModel: fresh.defaultModel } : {}),
    ...(fresh.available !== undefined ? { available: fresh.available } : {}),
    ...(fresh.quotaPercent !== undefined ? { quotaPercent: fresh.quotaPercent } : {}),
  };
}

interface StartPlanResult {
  readonly plan: Plan;
  readonly threadId?: string;
  readonly handoffMessageId?: string;
}

interface AutoStartReservationContext {
  readonly config: PlansConfig;
  readonly threadMap: Map<string, ThreadSummary>;
  readonly threadStatus: {
    readonly queriedIds: Set<string>;
    unavailable: boolean;
  };
  readonly memberMap: Map<string, MemberSummary>;
}

function mapLegacyStatus(status: string | undefined): PlanState {
  switch ((status ?? '').toLowerCase()) {
    case 'done':
      return 'done';
    case 'dispatched':
      return 'doing';
    case 'dropped':
    case 'cancelled':
    case 'canceled':
      return 'dropped';
    default:
      return 'later';
  }
}

export class PlansService {
  readonly #host: ModuleHost;
  readonly #store: PlansStore;
  readonly #now: () => number;

  constructor(host: ModuleHost, now: () => number = () => Date.now()) {
    this.#host = host;
    this.#now = now;
    this.#store = new PlansStore(host.storage, now);
  }

  async migrateOnStart(): Promise<V2MigrationReport> {
    return this.#store.migrateAllOwnersOnStart();
  }

  async readPatrol(ownerId: string): Promise<Readonly<Record<string, PatrolEntry>>> {
    const book = await this.#store.readPatrol(ownerId);
    return book.entries;
  }

  async readConfig(): Promise<PlansConfig> {
    const readNumber = async (key: string, fallback: number, min: number): Promise<number> => {
      try {
        const raw = await this.#host.config?.get(key);
        const value = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
        if (Number.isFinite(value) && value >= min) return Math.floor(value);
      } catch {
        // Fallback to default when host config is unavailable.
      }
      return fallback;
    };
    const readBoolean = async (key: string, fallback: boolean): Promise<boolean> => {
      try {
        const raw = await this.#host.config?.get(key);
        if (typeof raw === 'boolean') return raw;
        if (raw === 'true') return true;
        if (raw === 'false') return false;
      } catch {
        // Fallback to default when host config is unavailable.
      }
      return fallback;
    };
    return {
      stallMinutes: await readNumber('stallMinutes', DEFAULT_CONFIG.stallMinutes, 1),
      autoStart: await readBoolean('autoStart', DEFAULT_CONFIG.autoStart),
      autoStartPerMember: await readNumber('autoStartPerMember', DEFAULT_CONFIG.autoStartPerMember, 1),
      autoStartQuotaPercent: Math.min(
        100,
        await readNumber('autoStartQuotaPercent', DEFAULT_CONFIG.autoStartQuotaPercent, 1),
      ),
    };
  }

  async #resolveThread(threadId: string | undefined): Promise<ThreadSummary | null> {
    if (!threadId || !this.#host.threads) return null;
    try {
      return await this.#host.threads.get(threadId);
    } catch {
      return null;
    }
  }

  async #resolveMember(memberRef: string | undefined): Promise<MemberSummary | null> {
    const normalized = normalizeMemberId(memberRef);
    if (!normalized || !this.#host.members) return null;
    try {
      const direct = await this.#host.members.get(normalized);
      if (direct) return direct;
      const all = await this.#host.members.list();
      return (
        all.find(
          (m) =>
            memberRecordId(m) === normalized ||
            m.handle?.replace(/^@/, '') === normalized ||
            m.nickname === normalized ||
            m.name === normalized ||
            m.displayName === normalized,
        ) ?? null
      );
    } catch {
      return null;
    }
  }

  #validatePrerequisites(
    planMap: ReadonlyMap<string, Plan>,
    selfId: string,
    dependencies: string | undefined,
  ): void {
    const refs = planRefs(dependencies);
    for (const refId of refs) {
      if (refId === selfId) {
        throw new PlansError(400, `规划不能把自身设为前置依赖：${selfId}`);
      }
      if (!planMap.has(refId)) {
        throw new PlansError(400, `前置规划不存在：${refId}`);
      }
      const cycle = prerequisitePath(planMap, refId, selfId);
      if (cycle) {
        throw new PlansError(400, `前置依赖形成循环：${[selfId, ...cycle].join(' -> ')}`);
      }
    }
  }

  #normalizeWhen(when: string | undefined): string | undefined {
    const trimmed = normalizeText(when);
    if (!trimmed) return undefined;
    if (parseIsoTime(trimmed) === undefined) {
      throw new PlansError(400, '计划时间请填写有效的 ISO 日期时间');
    }
    return trimmed;
  }

  async note(actor: ServiceActor, input: NotePlanInput): Promise<Plan> {
    const title = input.title?.trim();
    if (!title) throw new PlansError(400, '请填写规划标题');
    const now = this.#now();
    const state: PlanState = input.state === 'doing' ? 'doing' : 'later';
    const homeThreadId = normalizeText(input.threadId) ?? normalizeText(actor.threadId);
    const atThreadId = normalizeText(input.at) ?? (state === 'doing' ? homeThreadId : undefined);
    const threadMeta = await this.#resolveThread(atThreadId ?? homeThreadId);
    const projectPath = threadProjectRef(threadMeta);
    const messageId = normalizeText(input.message) ?? normalizeText(actor.messageId);
    const when = this.#normalizeWhen(input.when);
    const acceptance = input.acceptance?.length
      ? withAcceptance([], input.acceptance, () => generateId('acc')).items
      : undefined;
    const rawAssignee =
      normalizeMemberId(input.assignee) ??
      (state === 'doing' && !actor.isOwner ? normalizeMemberId(actor.actorId) : undefined);
    const resolvedAssignee = rawAssignee ? await this.#resolveMember(rawAssignee) : null;
    const assignee = (resolvedAssignee ? memberRecordId(resolvedAssignee) : undefined) ?? rawAssignee;
    const createdBy = normalizeMemberId(actor.actorId) ?? DEFAULT_OWNER_ID;

    return this.#store.mutate(actor.ownerId, (book) => {
      const id = generateId('plan');
      const planMap = new Map(book.plans.map((p) => [p.id, p]));
      const dependencies =
        input.prerequisites !== undefined
          ? withPrerequisites(input.dependencies, input.prerequisites)
          : normalizeText(input.dependencies);
      this.#validatePrerequisites(planMap, id, dependencies);

      const trail: Step[] = [
        {
          at: now,
          by: createdBy,
          what: 'noted',
          ...(messageId ? { where: messageId } : {}),
        },
      ];
      if (state === 'doing') {
        trail.push({
          at: now,
          by: createdBy,
          what: 'started',
          ...(assignee ? { assignee } : {}),
          ...(atThreadId ? { where: atThreadId } : {}),
        });
      }

      const created: Plan = {
        id,
        title,
        state,
        createdBy,
        ...(homeThreadId ? { homeThreadId } : {}),
        ...(atThreadId ? { atThreadId } : {}),
        ...(projectPath ? { projectPath } : {}),
        from: {
          ...(homeThreadId ? { threadId: homeThreadId } : {}),
          ...(messageId ? { messageId } : {}),
          ...(input.doc?.resource?.trim()
            ? {
                doc: {
                  resource: input.doc.resource.trim(),
                  ...(input.doc.section?.trim() ? { section: input.doc.section.trim() } : {}),
                },
              }
            : {}),
        },
        ...(assignee ? { assignee } : {}),
        ...(input.dispatch ? { dispatch: input.dispatch } : {}),
        ...(normalizeText(input.description) ? { description: normalizeText(input.description) } : {}),
        ...(normalizeText(input.trigger) ? { trigger: normalizeText(input.trigger) } : {}),
        ...(when ? { when } : {}),
        ...(dependencies ? { dependencies } : {}),
        ...(acceptance ? { acceptance } : {}),
        ...(normalizeText(input.statement) ? { statement: normalizeText(input.statement) } : {}),
        trail,
        createdAt: now,
        updatedAt: now,
      };
      return {
        book: { ...book, plans: [...book.plans, created] },
        result: created,
      };
    });
  }

  async list(ownerId: string, filter: ListPlansFilter = {}): Promise<Plan[]> {
    const book = await this.#store.read(ownerId);
    const query = filter.query?.trim().toLowerCase();
    return book.plans
      .filter((plan) => {
        if (filter.state) {
          if (plan.state !== filter.state) return false;
        } else if (!filter.closed && !OPEN_STATES.includes(plan.state)) {
          return false;
        }
        if (filter.threadId) {
          const matchesThread =
            plan.homeThreadId === filter.threadId ||
            plan.atThreadId === filter.threadId ||
            plan.from.threadId === filter.threadId;
          if (!matchesThread) return false;
        }
        if (filter.projectPath && plan.projectPath !== filter.projectPath) {
          return false;
        }
        if (query) {
          const haystack = [
            plan.id,
            plan.title,
            plan.description,
            plan.dependencies,
            plan.assignee,
            plan.legacy?.projectId,
            ...(plan.legacy?.tags ?? []),
          ]
            .filter(Boolean)
            .join(' ')
            .toLowerCase();
          if (!haystack.includes(query)) return false;
        }
        return true;
      })
      .sort((a, b) => {
        if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
        return b.updatedAt - a.updatedAt;
      });
  }

  async get(ownerId: string, id: string): Promise<Plan> {
    const book = await this.#store.read(ownerId);
    const found = book.plans.find((plan) => plan.id === id);
    if (!found) throw new PlansError(404, `找不到规划：${id}`);
    return found;
  }

  async set(actor: ServiceActor, input: SetPlanInput): Promise<Plan> {
    const now = this.#now();
    const resolvedAtThread = input.at ? await this.#resolveThread(input.at) : null;
    const resolvedMemberInput = input.member ? await this.#resolveMember(input.member) : null;
    const canonicalMemberInput =
      input.member !== undefined
        ? (resolvedMemberInput ? memberRecordId(resolvedMemberInput) : undefined) ?? normalizeMemberId(input.member)
        : undefined;
    const memberMap = new Map<string, MemberSummary>();
    if ((input.check !== undefined || input.waiting !== undefined || input.member !== undefined) && this.#host.members) {
      const allMembers = await this.#host.members.list().catch(() => []);
      for (const m of allMembers) {
        const key = memberRecordId(m);
        if (key) memberMap.set(key, m);
      }
    }

    const mutation = await this.#store.mutate(actor.ownerId, (book) => {
      const index = book.plans.findIndex((p) => p.id === input.id);
      if (index < 0) throw new PlansError(404, `找不到规划：${input.id}`);
      const current = book.plans[index]!;
      const planMap = new Map(book.plans.map((p) => [p.id, p]));
      const nextTrail: Step[] = [...current.trail];

      let title = current.title;
      if (input.title !== undefined) {
        const nextTitle = input.title.trim();
        if (!nextTitle) throw new PlansError(400, '规划标题不能为空');
        if (nextTitle !== current.title) {
          title = nextTitle;
          nextTrail.push({ at: now, by: actor.actorId, what: 'retitled', why: nextTitle });
        }
      }

      let description = current.description;
      if (input.description !== undefined) description = normalizeText(input.description);

      let trigger = current.trigger;
      if (input.trigger !== undefined) trigger = normalizeText(input.trigger);

      let when = current.when;
      if (input.when !== undefined) when = this.#normalizeWhen(input.when);

      let dependencies = current.dependencies;
      if (input.dependencies !== undefined) dependencies = normalizeText(input.dependencies);
      if (input.prerequisites !== undefined) {
        dependencies = withPrerequisites(dependencies, input.prerequisites);
      }
      this.#validatePrerequisites(planMap, current.id, dependencies);

      let pinned = current.pinned;
      if (input.pinned !== undefined) pinned = input.pinned ? true : undefined;

      let dispatch = current.dispatch;
      if (input.dispatch !== undefined) dispatch = input.dispatch ?? undefined;

      let statement = current.statement;
      if (input.statement !== undefined) statement = normalizeText(input.statement);

      let from = current.from;
      let sourceChanged = false;
      if (input.message !== undefined) {
        const messageId = normalizeText(input.message);
        from = { ...from, ...(messageId ? { messageId } : {}) };
        if (!messageId) delete (from as { messageId?: string }).messageId;
        sourceChanged = true;
      }
      if (input.doc !== undefined) {
        if (input.doc === null) {
          const { doc: _removed, ...rest } = from;
          from = rest;
        } else {
          const resource = input.doc.resource.trim();
          if (!resource) throw new PlansError(400, '文档出处 resource 不能为空');
          from = {
            ...from,
            doc: {
              resource,
              ...(input.doc.section?.trim() ? { section: input.doc.section.trim() } : {}),
            },
          };
        }
        sourceChanged = true;
      }
      if (sourceChanged) {
        nextTrail.push({ at: now, by: actor.actorId, what: 'sourceCorrected' });
      }

      let homeThreadId = current.homeThreadId;
      if (input.threadId !== undefined) {
        const moved = normalizeText(input.threadId);
        if (moved && moved !== current.homeThreadId) {
          homeThreadId = moved;
          nextTrail.push({ at: now, by: actor.actorId, what: 'moved', where: moved });
        }
      }

      let atThreadId = current.atThreadId;
      let projectPath = current.projectPath;
      if (input.at !== undefined) {
        atThreadId = normalizeText(input.at);
        const resolvedProject = threadProjectRef(resolvedAtThread);
        if (resolvedProject) {
          projectPath = resolvedProject;
        }
      }

      let assignee = current.assignee;
      if (input.member !== undefined) {
        assignee = canonicalMemberInput;
        if (assignee !== current.assignee) {
          nextTrail.push({
            at: now,
            by: actor.actorId,
            what: 'started',
            ...(assignee ? { assignee } : {}),
            why: '转派负责成员',
          });
        }
      }

      let waiting: WaitingState | undefined = current.waiting;
      let waitSeq = current.waitSeq;
      let clearedWaiting = false;
      let waitingRoundChanged = false;
      if (input.waiting !== undefined) {
        if (input.waiting === null) {
          if (current.waiting) {
            waiting = undefined;
            clearedWaiting = true;
            waitingRoundChanged = true;
            nextTrail.push({ at: now, by: actor.actorId, what: 'continued' });
          }
        } else {
          const rawOn = normalizeMemberId(input.waiting.on);
          const on =
            rawOn === DEFAULT_OWNER_ID
              ? DEFAULT_OWNER_ID
              : resolveCanonicalMemberId(rawOn, memberMap);
          const why = input.waiting.why.trim();
          if (!on || !why) throw new PlansError(400, '声明卡点需填写等待对象与原因');
          const until = input.waiting.until ? parseIsoTime(input.waiting.until) : undefined;
          if (input.waiting.until && until === undefined) {
            throw new PlansError(400, '卡点预期恢复时间请填写有效的 ISO 日期时间');
          }
          const where = normalizeText(input.waiting.where) ?? normalizeText(actor.messageId);
          const sameExisting =
            current.waiting &&
            resolveCanonicalMemberId(current.waiting.on, memberMap) === on &&
            current.waiting.why.trim() === why;
          if (sameExisting && current.waiting) {
            // Re-declaring the same waiting target and reason preserves `since` and `seq`.
            waiting = {
              on,
              why,
              since: current.waiting.since,
              seq: current.waiting.seq,
              ...(until !== undefined
                ? { until }
                : current.waiting.until !== undefined
                  ? { until: current.waiting.until }
                  : {}),
              ...(where
                ? { where }
                : current.waiting.where
                  ? { where: current.waiting.where }
                  : {}),
            };
            waitSeq = Math.max(waitSeq ?? 0, waiting.seq);
          } else {
            const nextSeq = Math.max(waitSeq ?? 0, current.waiting?.seq ?? 0) + 1;
            waitSeq = nextSeq;
            waiting = {
              on,
              why,
              since: now,
              seq: nextSeq,
              ...(until !== undefined ? { until } : {}),
              ...(where ? { where } : {}),
            };
            waitingRoundChanged = true;
            nextTrail.push({
              at: now,
              by: actor.actorId,
              what: 'waiting',
              waitingOn: on,
              why,
              ...(where ? { where } : {}),
            });
          }
        }
      }

      let acceptance: readonly AcceptanceItem[] | undefined = current.acceptance;
      if (input.acceptance !== undefined) {
        if (input.acceptance === null) {
          guardOwnerItems(current.acceptance, [], actor.isOwner);
          acceptance = undefined;
        } else {
          const next = withAcceptance(current.acceptance, input.acceptance, () => generateId('acc'));
          guardOwnerItems(current.acceptance, next.items, actor.isOwner);
          acceptance = next.items.length > 0 ? next.items : undefined;
        }
      }
      if (input.check !== undefined) {
        if (!acceptance?.length) {
          throw new PlansError(400, '当前规划没有可记录结果的验收项');
        }
        const canonicalActorId = resolveCanonicalMemberId(actor.actorId, memberMap) ?? actor.actorId;
        const canonicalAssignee = resolveCanonicalMemberId(assignee, memberMap);
        const checked = checkAcceptance(
          acceptance,
          input.check,
          { id: canonicalActorId, isOwner: actor.isOwner, assignee: canonicalAssignee },
          now,
        );
        acceptance = checked.items;
        nextTrail.push({
          at: now,
          by: actor.actorId,
          what: 'checked',
          why: `${checked.item.id}: ${checked.item.state}${input.check.note ? `（${input.check.note.trim()}）` : ''}`,
        });
      }

      let state = current.state;
      let patrolCleared = waitingRoundChanged;
      if (input.state !== undefined && input.state !== current.state) {
        patrolCleared = true;
        if (input.state === 'done') {
          const pending = unmetAcceptance(acceptance);
          if (pending.length > 0) {
            throw new PlansError(
              400,
              `尚有 ${pending.length} 项验收未通过（${pending.map((item) => item.id).join(', ')}），通过后才能结项`,
            );
          }
          state = 'done';
          waiting = undefined;
          nextTrail.push({
            at: now,
            by: actor.actorId,
            what: 'done',
            ...(normalizeText(input.where) ?? actor.messageId
              ? { where: normalizeText(input.where) ?? actor.messageId }
              : {}),
            ...(normalizeText(input.why) ? { why: normalizeText(input.why) } : {}),
          });
        } else if (input.state === 'dropped') {
          const why = normalizeText(input.why);
          if (!why) throw new PlansError(400, '标记为不做了时必须填写原因（why）');
          state = 'dropped';
          waiting = undefined;
          nextTrail.push({
            at: now,
            by: actor.actorId,
            what: 'dropped',
            why,
            ...(normalizeText(input.where) ?? actor.messageId
              ? { where: normalizeText(input.where) ?? actor.messageId }
              : {}),
          });
        } else if (input.state === 'doing') {
          state = 'doing';
          atThreadId = atThreadId ?? homeThreadId ?? actor.threadId;
          if (!assignee && !actor.isOwner) {
            assignee = resolveCanonicalMemberId(actor.actorId, memberMap) ?? normalizeMemberId(actor.actorId);
          }
          nextTrail.push({
            at: now,
            by: actor.actorId,
            what: current.state === 'done' || current.state === 'dropped' ? 'reopened' : 'started',
            ...(assignee ? { assignee } : {}),
            ...(atThreadId ? { where: atThreadId } : {}),
          });
        } else if (input.state === 'later') {
          const wasDoing = current.state === 'doing';
          state = 'later';
          waiting = undefined;
          if (wasDoing) {
            const whenMs = parseIsoTime(when);
            if (whenMs !== undefined && whenMs > now) {
              if (input.dispatch === undefined && !dispatch && current.atThreadId) {
                dispatch = {
                  mode: 'existing',
                  threadId: current.atThreadId,
                  ...(assignee ? { member: assignee } : {}),
                };
              }
            } else {
              // Deferring without a future `when` cancels due auto-start arrangements so tick() does not immediately restart.
              if (input.dispatch === undefined) {
                dispatch = undefined;
              }
              if (whenMs !== undefined && whenMs <= now) {
                when = undefined;
              }
            }
          }
          nextTrail.push({
            at: now,
            by: actor.actorId,
            what: 'reopened',
            ...(normalizeText(input.why) ? { why: normalizeText(input.why) } : {}),
          });
        }
      }

      const updated: Plan = {
        id: current.id,
        title,
        state,
        createdBy: current.createdBy,
        ...(homeThreadId ? { homeThreadId } : {}),
        ...(atThreadId ? { atThreadId } : {}),
        ...(projectPath ? { projectPath } : {}),
        from,
        ...(assignee ? { assignee } : {}),
        ...(dispatch ? { dispatch } : {}),
        ...(pinned ? { pinned } : {}),
        ...(description ? { description } : {}),
        ...(trigger ? { trigger } : {}),
        ...(when ? { when } : {}),
        ...(dependencies ? { dependencies } : {}),
        ...(waiting ? { waiting } : {}),
        ...(waitSeq !== undefined ? { waitSeq } : {}),
        ...(acceptance ? { acceptance } : {}),
        ...(statement ? { statement } : {}),
        ...(current.legacy ? { legacy: current.legacy } : {}),
        ...(current.pendingStartClaimId && state === 'doing'
          ? { pendingStartClaimId: current.pendingStartClaimId }
          : {}),
        trail: nextTrail,
        createdAt: current.createdAt,
        updatedAt: now,
      };
      const nextPlans = book.plans.map((p, idx) => (idx === index ? updated : p));
      return {
        book: { ...book, plans: nextPlans },
        result: {
          plan: updated,
          patrolCleared,
          clearedWaiting,
          previousWaitingOn: current.waiting?.on,
        },
      };
    });

    if (mutation.patrolCleared) {
      await this.#store.deletePatrolEntry(actor.ownerId, mutation.plan.id).catch(() => {});
    }

    // Explicit wait clearance hands the ball back and wakes the responsible assignee if cleared by someone else.
    if (
      mutation.clearedWaiting &&
      mutation.plan.state === 'doing' &&
      mutation.plan.assignee &&
      this.#host.messaging
    ) {
      const canonicalAssignee = resolveCanonicalMemberId(mutation.plan.assignee, memberMap) ?? mutation.plan.assignee;
      const canonicalActor = resolveCanonicalMemberId(actor.actorId, memberMap) ?? normalizeMemberId(actor.actorId);
      const assigneeMember = memberMap.get(canonicalAssignee);
      const targetThread = mutation.plan.atThreadId ?? mutation.plan.homeThreadId;
      const canWakeAssignee =
        Boolean(targetThread) &&
        canonicalAssignee !== DEFAULT_OWNER_ID &&
        canonicalAssignee !== IDENTITY_ID &&
        canonicalActor !== canonicalAssignee &&
        assigneeMember?.available !== false &&
        (memberMap.size === 0 || memberMap.has(canonicalAssignee));
      if (canWakeAssignee && targetThread) {
        const mentionHandle =
          assigneeMember?.handle?.replace(/^@/, '') ?? assigneeMember?.nickname ?? canonicalAssignee;
        const clearedByLabel = actor.isOwner ? '机主' : `@${actor.actorId}`;
        const prevWaitLabel = mutation.previousWaitingOn ? `（原等 @${mutation.previousWaitingOn}）` : '';
        try {
          await this.#host.messaging.send({
            threadId: targetThread,
            idempotencyKey: `plans:wait-cleared:${mutation.plan.id}:${mutation.plan.waitSeq ?? 0}:${now}`,
            identity: IDENTITY_ID,
            wake: { catId: canonicalAssignee, exact: true as const },
            payload: buildTextDraft(
              `@${mentionHandle} 规划「${mutation.plan.title}」（\`${mutation.plan.id}\`）的等待已由 ${clearedByLabel} 解除${prevWaitLabel}，请继续推进。`,
              `wait-cleared-${mutation.plan.id}-${now}`,
            ),
          });
        } catch (error) {
          this.#host.log('warn', 'plans.waiting_clear_wake_failed', {
            planId: mutation.plan.id,
            assignee: canonicalAssignee,
            error: error instanceof Error ? error.message : 'unknown',
          });
        }
      }
    }

    return mutation.plan;
  }

  async start(actor: ServiceActor, input: StartPlanInput): Promise<StartPlanResult> {
    const started = await this.#startPlan(actor, input);
    if (!started) {
      throw new PlansError(409, '规划在开工预留期间发生并发变更，请重试');
    }
    return started;
  }

  async #startPlan(
    actor: ServiceActor,
    input: StartPlanInput,
    autoStart?: AutoStartReservationContext,
  ): Promise<StartPlanResult | undefined> {
    const selectMember = (plan: Plan): string | undefined =>
      normalizeMemberId(input.member) ??
      normalizeMemberId(plan.dispatch?.member) ??
      plan.assignee;
    const selectExistingThread = (plan: Plan): string | undefined =>
      normalizeText(input.threadId) ??
      (plan.dispatch?.mode === 'existing' ? normalizeText(plan.dispatch.threadId) : undefined) ??
      (plan.dispatch?.mode === 'new'
        ? normalizeText(plan.atThreadId)
        : normalizeText(plan.atThreadId) ?? normalizeText(plan.homeThreadId) ?? normalizeText(actor.threadId));
    const missingAutoStartThreads = (plan: Plan): string[] => {
      if (!autoStart || !this.#host.threads) return [];
      const candidates = [plan.homeThreadId, plan.atThreadId, plan.dispatch?.threadId];
      const missing: string[] = [];
      for (const id of candidates) {
        if (id && !autoStart.threadStatus.queriedIds.has(id) && !missing.includes(id)) {
          missing.push(id);
        }
      }
      return missing;
    };

    // Atomically reserve/claim the plan via CAS before performing any external side effects
    // (thread creation, participant admission, or handoff messaging). If the plan's selected
    // member or execution thread changes while awaiting Host lookups, re-resolve against the
    // latest snapshot and retry the CAS so concurrent reassignments/moves are never lost.
    const claimId = randomBytes(6).toString('hex');
    let preview: Plan;
    try {
      preview = await this.get(actor.ownerId, input.id);
    } catch (error) {
      if (autoStart && error instanceof PlansError && error.status === 404) {
        return undefined;
      }
      throw error;
    }
    let memberInfo: MemberSummary | null = null;
    let assignee: string | undefined;
    type StartReservation = {
      readonly previousAssignee?: string;
      readonly previousAtThreadId?: string;
      readonly previousProjectPath?: string;
      readonly claimed: Plan;
      readonly initialThreadId?: string;
      readonly initialProjectPath?: string;
    };
    type StartCasResult =
      | { readonly status: 'retry'; readonly snapshot: Plan }
      | { readonly status: 'skip' }
      | { readonly status: 'reserved'; readonly reservation: StartReservation };

    let reservation: StartReservation | undefined;

    for (let attempt = 0; attempt < 5; attempt++) {
      if (autoStart && this.#host.threads) {
        const missingIds = missingAutoStartThreads(preview);
        if (missingIds.length > 0) {
          try {
            const fetched = await this.#host.threads.list({ threadIds: missingIds });
            for (const thread of fetched) autoStart.threadMap.set(thread.id, thread);
            for (const id of missingIds) autoStart.threadStatus.queriedIds.add(id);
          } catch {
            for (const id of missingIds) autoStart.threadStatus.queriedIds.add(id);
            autoStart.threadStatus.unavailable = true;
          }
        }
      }
      const chosenMember = selectMember(preview);
      const previewThreadId = selectExistingThread(preview);
      const [resolvedMember, resolvedExistingThread] = await Promise.all([
        this.#resolveMember(chosenMember),
        previewThreadId ? this.#resolveThread(previewThreadId) : Promise.resolve(null),
      ]);
      if (autoStart && resolvedMember) {
        const memberKey = memberRecordId(resolvedMember);
        if (memberKey) {
          autoStart.memberMap.set(
            memberKey,
            mergeMemberSummary(autoStart.memberMap.get(memberKey), resolvedMember),
          );
        }
      }
      const resolvedAssignee = (resolvedMember ? memberRecordId(resolvedMember) : undefined) ?? chosenMember;
      const existingThreadProject = threadProjectRef(resolvedExistingThread);
      const now = this.#now();

      const cas = await this.#store.mutate<StartCasResult>(actor.ownerId, (book) => {
        const idx = book.plans.findIndex((p) => p.id === input.id);
        if (idx < 0) {
          if (autoStart) return { book, result: { status: 'skip' as const } };
          throw new PlansError(404, `找不到规划：${input.id}`);
        }
        const current = book.plans[idx]!;
        if (current.state === 'doing') {
          if (autoStart) return { book, result: { status: 'skip' as const } };
          throw new PlansError(409, `规划状态已变更（${current.state}），无法重复开工`);
        }
        if (current.state !== 'later') {
          if (autoStart) return { book, result: { status: 'skip' as const } };
          throw new PlansError(400, `只有「规划（later）」状态的事项可以开工，当前状态为 ${current.state}`);
        }

        const currentChosenMember = selectMember(current);
        const existingThreadId = selectExistingThread(current);
        if (currentChosenMember !== chosenMember || existingThreadId !== previewThreadId) {
          return { book, result: { status: 'retry' as const, snapshot: current } };
        }
        if (autoStart) {
          if (!current.dispatch) {
            return { book, result: { status: 'skip' as const } };
          }
          if (missingAutoStartThreads(current).length > 0) {
            return { book, result: { status: 'retry' as const, snapshot: current } };
          }
          const livePlanMap = new Map(book.plans.map((p) => [p.id, p]));
          const liveActiveCounts = countActivePlansByMember(
            book.plans,
            autoStart.threadMap,
            autoStart.memberMap,
            autoStart.threadStatus,
          );
          const hold = evaluateAutoStartHold({
            plan: current,
            planMap: livePlanMap,
            threadMap: autoStart.threadMap,
            threadStatus: autoStart.threadStatus,
            memberMap: autoStart.memberMap,
            activeCountByMember: liveActiveCounts,
            config: autoStart.config,
            now,
          });
          if (hold !== undefined) {
            return { book, result: { status: 'skip' as const } };
          }
        }
        if (!existingThreadId && !this.#host.threads?.create) {
          throw new PlansError(400, '缺少承接对话，无法开工，请先指定承接对话或预设执行安排');
        }
        const initialProjectPath =
          normalizeText(input.projectPath) ??
          normalizeText(current.dispatch?.projectPath) ??
          existingThreadProject ??
          current.projectPath;
        const step: Step = {
          at: now,
          by: actor.actorId,
          what: 'started',
          claimId,
          ...(resolvedAssignee ? { assignee: resolvedAssignee } : {}),
          ...(existingThreadId ? { where: existingThreadId } : {}),
          ...(input.note ? { why: input.note } : {}),
        };
        const claimed: Plan = {
          ...current,
          state: 'doing',
          pendingStartClaimId: claimId,
          ...(existingThreadId ? { atThreadId: existingThreadId } : {}),
          ...(initialProjectPath ? { projectPath: initialProjectPath } : {}),
          ...(resolvedAssignee ? { assignee: resolvedAssignee } : {}),
          trail: [...current.trail, step],
          updatedAt: now,
        };
        return {
          book: { ...book, plans: book.plans.map((p, i) => (i === idx ? claimed : p)) },
          result: {
            status: 'reserved' as const,
            reservation: {
              previousAssignee: current.assignee,
              previousAtThreadId: current.atThreadId,
              previousProjectPath: current.projectPath,
              claimed,
              initialThreadId: existingThreadId,
              initialProjectPath,
            },
          },
        };
      });

      if (cas.status === 'skip') {
        return undefined;
      }
      if (cas.status === 'reserved') {
        memberInfo = resolvedMember;
        assignee = resolvedAssignee;
        reservation = cas.reservation;
        break;
      }
      preview = cas.snapshot;
    }

    if (!reservation) {
      if (autoStart) return undefined;
      throw new PlansError(409, '规划在开工预留期间发生并发变更，请重试');
    }

    let targetThreadId = reservation.initialThreadId;
    let projectPath = reservation.initialProjectPath;
    let handoffMessageId: string | undefined;
    let createdNewThread = false;

    try {
      if (!targetThreadId && this.#host.threads?.create) {
        const hostProjectRef =
          projectPath && !projectPath.startsWith('legacy-project:') ? projectPath : undefined;
        const created = await this.#host.threads.create({
          title: normalizeText(input.title) ?? reservation.claimed.title,
          ...(hostProjectRef ? { projectRef: hostProjectRef } : {}),
          ...(assignee ? { participants: [assignee] } : {}),
        });
        targetThreadId = created.id;
        projectPath = threadProjectRef(created) ?? projectPath;
        createdNewThread = true;
      }

      if (!targetThreadId) {
        throw new PlansError(400, '缺少承接对话，无法开工，请先指定承接对话或预设执行安排');
      }

      if (assignee && !createdNewThread && this.#host.threads?.addParticipants) {
        await this.#host.threads.addParticipants({
          threadId: targetThreadId,
          catIds: [assignee],
        });
      }

      if (this.#host.messaging) {
        const mentionHandle =
          memberInfo?.handle?.replace(/^@/, '') ?? memberInfo?.nickname ?? assignee;
        const mentionPrefix = mentionHandle ? `@${mentionHandle} ` : '';
        const lines = [
          `${mentionPrefix}开始执行规划「${reservation.claimed.title}」（\`${reservation.claimed.id}\`）`,
          ...(reservation.claimed.description ? [`目标：${reservation.claimed.description}`] : []),
          ...(input.note ? [`说明：${input.note}`] : []),
          '完成后请沿用同一规划编号附结项回执收口。',
        ];
        const receipt = await this.#host.messaging.send({
          threadId: targetThreadId,
          idempotencyKey: `plans:start:${reservation.claimed.id}:${claimId}`,
          identity: IDENTITY_ID,
          ...(assignee && assignee !== 'owner' ? { wake: { catId: assignee, exact: true as const } } : {}),
          payload: buildTextDraft(lines.join('\n'), `handoff-${reservation.claimed.id}-${claimId}`),
        });
        handoffMessageId = receipt.messageId ?? receipt.id;
      }
    } catch (error) {
      this.#host.log('warn', 'plans.start.dispatch_failed_rolling_back', {
        planId: reservation.claimed.id,
        threadId: targetThreadId,
        error: error instanceof Error ? error.message : 'unknown',
      });
      await this.#store.mutate(actor.ownerId, (book) => {
        const idx = book.plans.findIndex((p) => p.id === reservation.claimed.id);
        if (idx < 0) return { book, result: undefined };
        const current = book.plans[idx]!;
        if (current.pendingStartClaimId !== claimId) {
          return { book, result: undefined };
        }
        const {
          pendingStartClaimId: _c,
          assignee: currentAssignee,
          atThreadId: currentAtThreadId,
          projectPath: currentProjectPath,
          ...rest
        } = current;
        const restoredAssignee =
          currentAssignee === assignee && assignee !== reservation.previousAssignee
            ? reservation.previousAssignee
            : currentAssignee;
        const destinationChanged = currentAtThreadId !== reservation.initialThreadId;
        const projectChanged = currentProjectPath !== reservation.initialProjectPath;
        // Preserve a newly created thread so a retry reuses it instead of creating duplicates,
        // unless a concurrent edit already moved the destination or project.
        const restoredAtThreadId = destinationChanged
          ? currentAtThreadId
          : createdNewThread && targetThreadId
            ? targetThreadId
            : reservation.initialThreadId !== reservation.previousAtThreadId
              ? reservation.previousAtThreadId
              : currentAtThreadId;
        const restoredProjectPath =
          projectChanged || destinationChanged
            ? currentProjectPath
            : createdNewThread && projectPath
              ? projectPath
              : reservation.initialProjectPath !== reservation.previousProjectPath
                ? reservation.previousProjectPath
                : currentProjectPath;
        const restored: Plan = {
          ...rest,
          state: 'later',
          ...(restoredAssignee ? { assignee: restoredAssignee } : {}),
          ...(restoredAtThreadId ? { atThreadId: restoredAtThreadId } : {}),
          ...(restoredProjectPath ? { projectPath: restoredProjectPath } : {}),
          trail: current.trail.filter((step) => step.claimId !== claimId),
        };
        return {
          book: { ...book, plans: book.plans.map((p, i) => (i === idx ? restored : p)) },
          result: undefined,
        };
      });
      if (error instanceof PlansError) throw error;
      throw new PlansError(
        502,
        `开工派发失败，规划已回滚为「记着」：${error instanceof Error ? error.message : 'unknown'}`,
      );
    }

    const finalized = await this.#store.mutate(actor.ownerId, (book) => {
      const idx = book.plans.findIndex((p) => p.id === reservation.claimed.id);
      if (idx < 0) throw new PlansError(404, `找不到规划：${reservation.claimed.id}`);
      const current = book.plans[idx]!;
      const { pendingStartClaimId: _cleared, ...rest } = current;
      const nextTrail = current.trail.map((step) => {
        if (step.claimId !== claimId) return step;
        const { claimId: _stepClaim, ...cleanStep } = step;
        return handoffMessageId ?? targetThreadId
          ? { ...cleanStep, where: handoffMessageId ?? targetThreadId }
          : cleanStep;
      });
      const destinationChanged = current.atThreadId !== reservation.initialThreadId;
      const projectChanged = current.projectPath !== reservation.initialProjectPath;
      const next: Plan = {
        ...rest,
        ...(current.pendingStartClaimId && current.pendingStartClaimId !== claimId
          ? { pendingStartClaimId: current.pendingStartClaimId }
          : {}),
        ...(!destinationChanged && targetThreadId ? { atThreadId: targetThreadId } : {}),
        ...(!destinationChanged && !projectChanged && projectPath ? { projectPath } : {}),
        trail: nextTrail,
      };
      return {
        book: { ...book, plans: book.plans.map((p, i) => (i === idx ? next : p)) },
        result: next,
      };
    });

    await this.#store.deletePatrolEntry(actor.ownerId, finalized.id).catch(() => {});

    return { plan: finalized, threadId: finalized.atThreadId ?? targetThreadId, handoffMessageId };
  }

  /**
   * Idempotent one-time import bridge for legacy Mission Hub / Backlog items,
   * preserving historical `projectId`, priority, tags, and dispatched thread links.
   */
  async importLegacyBacklog(
    actor: ServiceActor,
    rawItems: readonly LegacyBacklogItem[],
  ): Promise<LegacyImportResult> {
    if (!Array.isArray(rawItems)) {
      throw new PlansError(400, '请提供旧 Backlog 条目数组（JSON array）');
    }
    const now = this.#now();
    return this.#store.mutate(actor.ownerId, (book) => {
      const existingLegacyIds = new Set(
        book.plans
          .map((p) => p.legacy?.legacyItemId)
          .filter((id): id is string => typeof id === 'string' && id.length > 0),
      );
      const nextPlans: Plan[] = [...book.plans];
      const importedIds: string[] = [];
      let skippedDuplicates = 0;
      let withLegacyProjectId = 0;

      for (const item of rawItems) {
        const legacyId = typeof item?.id === 'string' ? item.id.trim() : '';
        const title = typeof item?.title === 'string' ? item.title.trim() : '';
        if (!legacyId || !title) continue;
        if (existingLegacyIds.has(legacyId)) {
          skippedDuplicates += 1;
          continue;
        }
        const state = mapLegacyStatus(item.status);
        const legacyProjectId = normalizeText(item.projectId);
        if (legacyProjectId) withLegacyProjectId += 1;

        const tags = Array.isArray(item.tags)
          ? item.tags.filter((t: unknown): t is string => typeof t === 'string' && t.trim().length > 0)
          : [];
        const metaLines: string[] = [];
        if (item.summary?.trim()) metaLines.push(item.summary.trim());
        const metaBadges = [
          legacyProjectId ? `legacyProjectId:${legacyProjectId}` : undefined,
          item.priority ? `priority:${item.priority}` : undefined,
          tags.length > 0 ? `tags:${tags.join(',')}` : undefined,
        ].filter(Boolean);
        if (metaBadges.length > 0) {
          metaLines.push(`[Legacy Backlog ${legacyId}] ${metaBadges.join(' · ')}`);
        }

        const createdAt = typeof item.createdAt === 'number' ? item.createdAt : now;
        const updatedAt = typeof item.updatedAt === 'number' ? item.updatedAt : now;
        const atThreadId = normalizeText(item.dispatchedThreadId);
        const assignee = normalizeMemberId(item.claimedBy);

        const plan: Plan = {
          id: generateId('plan'),
          title,
          state,
          createdBy: normalizeMemberId(actor.actorId) ?? DEFAULT_OWNER_ID,
          ...(atThreadId ? { homeThreadId: atThreadId, atThreadId } : {}),
          ...(legacyProjectId ? { projectPath: `legacy-project:${legacyProjectId}` } : {}),
          from: {
            ...(atThreadId ? { threadId: atThreadId } : {}),
          },
          ...(assignee ? { assignee } : {}),
          ...(metaLines.length > 0 ? { description: metaLines.join('\n') } : {}),
          legacy: {
            source: 'legacy-backlog',
            legacyItemId: legacyId,
            ...(legacyProjectId ? { projectId: legacyProjectId } : {}),
            ...(item.priority ? { priority: item.priority } : {}),
            ...(tags.length > 0 ? { tags } : {}),
            importedAt: now,
          },
          trail: [
            {
              at: createdAt,
              by: actor.actorId,
              what: 'imported',
              why: `从旧 Mission Hub Backlog（${legacyId}${legacyProjectId ? ` · projectId=${legacyProjectId}` : ''}）导入`,
            },
          ],
          createdAt,
          updatedAt,
        };
        existingLegacyIds.add(legacyId);
        nextPlans.push(plan);
        importedIds.push(plan.id);
      }

      return {
        book: { ...book, plans: nextPlans },
        result: {
          total: rawItems.length,
          imported: importedIds.length,
          skippedDuplicates,
          withLegacyProjectId,
          importedIds,
        },
      };
    });
  }

  async legacyImportStatus(ownerId: string): Promise<LegacyImportStatus> {
    const book = await this.#store.read(ownerId);
    const imported = book.plans.filter((p) => p.legacy?.source === 'legacy-backlog');
    let lastImportedAt: number | undefined;
    for (const plan of imported) {
      const ts = plan.legacy?.importedAt;
      if (ts !== undefined && (lastImportedAt === undefined || ts > lastImportedAt)) {
        lastImportedAt = ts;
      }
    }
    return {
      importedCount: imported.length,
      withLegacyProjectIdCount: imported.filter((p) => Boolean(p.legacy?.projectId)).length,
      openImportedCount: imported.filter((p) => OPEN_STATES.includes(p.state)).length,
      ...(lastImportedAt !== undefined ? { lastImportedAt } : {}),
    };
  }

  /**
   * Periodic scheduler tick (v2):
   * 1) Auto-start ready `later` plans with a preset `dispatch` arrangement.
   * 2) Run unified 4-tier escalation patrol (`handler → assignee → createdBy → owner`)
   *    with persisted patrol state in plugin storage.
   */
  async tick(): Promise<TickSummary> {
    const now = this.#now();
    const config = await this.readConfig();
    const owners = await this.#store.listOwners();
    const autoStarted: string[] = [];
    const reminded: string[] = [];
    const escalated: TickEscalationEvent[] = [];
    const stallMs = config.stallMinutes * 60_000;

    const members = this.#host.members ? await this.#host.members.list().catch(() => []) : [];
    const memberMap = new Map<string, MemberSummary>();
    for (const m of members) {
      const key = memberRecordId(m);
      if (key) memberMap.set(key, m);
    }

    const memberLabel = (id: string): string => {
      if (id === DEFAULT_OWNER_ID) return '机主';
      const m = memberMap.get(id);
      return m?.displayName || m?.nickname || m?.name || `@${id}`;
    };

    const isEligibleMember = (id: string | undefined): id is string => {
      if (!id || id === DEFAULT_OWNER_ID || id === IDENTITY_ID) return false;
      if (memberMap.size === 0) return true;
      const m = memberMap.get(id);
      return Boolean(m && m.available !== false);
    };

    const loadThreadsForPlans = async (plans: readonly Plan[]): Promise<{
      readonly threads: Map<string, ThreadSummary>;
      readonly status: {
        readonly queriedIds: Set<string>;
        unavailable: boolean;
      };
    }> => {
      const ids = new Set<string>();
      for (const p of plans) {
        if (p.homeThreadId) ids.add(p.homeThreadId);
        if (p.atThreadId) ids.add(p.atThreadId);
        if (p.dispatch?.threadId) ids.add(p.dispatch.threadId);
      }
      const map = new Map<string, ThreadSummary>();
      if (!this.#host.threads || ids.size === 0) {
        return { threads: map, status: { queriedIds: new Set<string>(), unavailable: false } };
      }
      try {
        const list = await this.#host.threads.list({ threadIds: [...ids] });
        for (const t of list) map.set(t.id, t);
        return { threads: map, status: { queriedIds: ids, unavailable: false } };
      } catch {
        // Fail safe when thread visibility cannot be queried: silence linked plans in tick().
        return { threads: map, status: { queriedIds: ids, unavailable: true } };
      }
    };

    for (const ownerId of owners) {
      const initialBook = await this.#store.read(ownerId);
      const { threads: threadMap, status: threadStatus } = await loadThreadsForPlans(initialBook.plans);

      // 1. Auto-start eligible `later` plans (archived/omitted plans & targets stay silent)
      if (config.autoStart) {
        const planMap = new Map(initialBook.plans.map((p) => [p.id, p]));
        const activeCountByMember = countActivePlansByMember(initialBook.plans, threadMap, memberMap, threadStatus);
        const autoStartContext: AutoStartReservationContext = {
          config,
          threadMap,
          threadStatus,
          memberMap,
        };
        for (const plan of initialBook.plans) {
          if (plan.state !== 'later' || !plan.dispatch) continue;
          const hold = evaluateAutoStartHold({
            plan,
            planMap,
            threadMap,
            threadStatus,
            memberMap,
            activeCountByMember,
            config,
            now,
          });
          if (hold !== undefined) continue;

          try {
            const started = await this.#startPlan(
              { ownerId, actorId: IDENTITY_ID, isOwner: true },
              { id: plan.id, note: '前置与约定时间已就绪，自动开工' },
              autoStartContext,
            );
            if (started) {
              autoStarted.push(plan.id);
              const claimedAssignee =
                resolveCanonicalMemberId(started.plan.assignee, memberMap) ??
                effectiveAutoStartAssignee(started.plan, memberMap);
              if (claimedAssignee) {
                activeCountByMember.set(claimedAssignee, (activeCountByMember.get(claimedAssignee) ?? 0) + 1);
              }
            }
          } catch (error) {
            this.#host.log('warn', 'plans.tick.autostart_failed', {
              ownerId,
              planId: plan.id,
              error: error instanceof Error ? error.message : 'unknown',
            });
          }
        }
      }

      // 2. Unified 4-tier escalation patrol (`handler -> assignee -> createdBy -> owner`)
      const latestBook = await this.#store.read(ownerId);
      const patrolBook = await this.#store.readPatrol(ownerId);
      const activeDoingIds = new Set<string>();
      const patrolUpdates = new Map<string, PatrolEntry>();

      for (const plan of latestBook.plans) {
        if (plan.state !== 'doing') continue;
        activeDoingIds.add(plan.id);
        if (isPlanArchived(plan, threadMap, threadStatus)) continue;

        let roundKey: string;
        let roundStart: number;
        if (plan.waiting) {
          if (plan.waiting.until !== undefined && now < plan.waiting.until) {
            continue;
          }
          roundKey = `wait:${plan.waiting.seq}`;
          roundStart = plan.waiting.until ?? plan.waiting.since;
        } else {
          let lastWorkAt = plan.updatedAt;
          const workThread = plan.atThreadId ?? plan.homeThreadId;
          if (workThread && this.#host.threads?.readMessages) {
            try {
              const recent = await this.#host.threads.readMessages(workThread, { limit: 5 });
              for (const msg of recent) {
                if (msg.senderId === IDENTITY_ID) continue;
                const msgTime = toTimestamp(msg.timestamp ?? msg.createdAt);
                if (msgTime !== undefined && msgTime > lastWorkAt) {
                  lastWorkAt = msgTime;
                }
              }
            } catch {
              // Ignore read failure and fall back to plan.updatedAt.
            }
          }
          const startedStep = [...plan.trail].reverse().find((s) => s.what === 'started');
          const startedAt = startedStep?.at ?? plan.createdAt;
          roundKey = `work:${startedAt}:${lastWorkAt}`;
          roundStart = lastWorkAt;
        }

        const existing = patrolBook.entries[plan.id];
        const currentEntry: PatrolEntry =
          existing && existing.roundKey === roundKey
            ? existing
            : { roundKey, level: 0, lastAt: roundStart };

        if (currentEntry.level >= 4) continue;
        const anchorAt =
          currentEntry.level === 0
            ? Math.max(roundStart, currentEntry.baselineAt ?? 0)
            : currentEntry.lastAt;
        if (now - anchorAt < stallMs) continue;

        const rawHandler = deriveHandler(plan);
        const canonicalHandler =
          rawHandler === DEFAULT_OWNER_ID
            ? DEFAULT_OWNER_ID
            : resolveCanonicalMemberId(rawHandler, memberMap);
        const canonicalAssignee = resolveCanonicalMemberId(plan.assignee, memberMap);
        const canonicalCreator =
          plan.createdBy === DEFAULT_OWNER_ID
            ? DEFAULT_OWNER_ID
            : resolveCanonicalMemberId(plan.createdBy, memberMap);

        const tierTargets: Record<1 | 2 | 3 | 4, string | undefined> = {
          1: canonicalHandler,
          2: canonicalAssignee,
          3: canonicalCreator,
          4: DEFAULT_OWNER_ID,
        };

        // Track targets already notified in lower tiers of this round to avoid duplicate nudges.
        const notifiedMembers = new Set<string>();
        for (const prevTier of [1, 2, 3] as const) {
          if (prevTier <= currentEntry.level) {
            const prevTarget = tierTargets[prevTier];
            if (prevTarget && prevTarget !== DEFAULT_OWNER_ID) {
              notifiedMembers.add(prevTarget);
            }
          }
        }

        let nextLevel: EscalationLevel | undefined;
        let nextTarget: string | undefined;
        if (canonicalHandler === DEFAULT_OWNER_ID) {
          // Ball is with owner: skip member tiers and deliver owner escalation directly once.
          nextLevel = 4;
          nextTarget = DEFAULT_OWNER_ID;
        } else {
          for (const candidateLevel of [1, 2, 3, 4] as const) {
            if (candidateLevel <= currentEntry.level) continue;
            if (candidateLevel === 4) {
              nextLevel = 4;
              nextTarget = DEFAULT_OWNER_ID;
              break;
            }
            const candidate = tierTargets[candidateLevel];
            if (isEligibleMember(candidate) && !notifiedMembers.has(candidate)) {
              nextLevel = candidateLevel;
              nextTarget = candidate;
              break;
            }
          }
        }

        if (!nextLevel || !nextTarget) continue;

        const elapsedMinutes = Math.max(1, Math.round((now - roundStart) / 60_000));
        const stuckLabel = canonicalHandler ? memberLabel(canonicalHandler) : '当前负责人';
        const reason = plan.waiting
          ? `等待 ${memberLabel(canonicalHandler ?? plan.waiting.on)}（${plan.waiting.why}）已持续 ${elapsedMinutes} 分钟`
          : `规划「${plan.title}」（${stuckLabel} 跟进中）已 ${elapsedMinutes} 分钟未见新进展`;
        const tierLabel =
          nextLevel === 1
            ? '第 1 档·提醒当前处理人'
            : nextLevel === 2
              ? '第 2 档·升级至负责人'
              : nextLevel === 3
                ? '第 3 档·升级至登记人'
                : '第 4 档·升级至机主';
        const suggestion =
          nextLevel === 1
            ? '请更新进展、解除等待或说明卡点。'
            : nextLevel === 2
              ? '请介入协调、改派或退回规划。'
              : nextLevel === 3
                ? '请协同跟进或调整安排（不会自动改派）。'
                : '请查看规划看板并决策后续处理（不会自动改派）。';

        const targetThread = plan.atThreadId ?? plan.homeThreadId;
        let deliveredMessageId: string | undefined;
        if (targetThread && this.#host.messaging) {
          const isMemberTier = nextLevel <= 3;
          const targetMember = isMemberTier ? memberMap.get(nextTarget) : undefined;
          const mentionPrefix =
            nextLevel === 4
              ? '@owner '
              : `@${targetMember?.handle?.replace(/^@/, '') ?? targetMember?.nickname ?? nextTarget} `;
          try {
            const receipt = await this.#host.messaging.send({
              threadId: targetThread,
              idempotencyKey: `plans:patrol:${plan.id}:${roundKey}:tier:${nextLevel}`,
              identity: IDENTITY_ID,
              ...(isMemberTier ? { wake: { catId: nextTarget, exact: true as const } } : {}),
              payload: buildTextDraft(
                `${mentionPrefix}巡检升级（\`${plan.id}\` · ${tierLabel}）：${reason}。${suggestion}`,
                `patrol-${plan.id}-${nextLevel}-${now}`,
              ),
            });
            deliveredMessageId = receipt.messageId ?? receipt.id;
          } catch (error) {
            this.#host.log('warn', 'plans.tick.patrol_failed', {
              ownerId,
              planId: plan.id,
              level: nextLevel,
              target: nextTarget,
              error: error instanceof Error ? error.message : 'unknown',
            });
            continue;
          }
        }

        patrolUpdates.set(plan.id, {
          roundKey,
          level: nextLevel,
          lastAt: now,
          ...(deliveredMessageId ? { where: deliveredMessageId } : {}),
        });

        // Append trail record without bumping `updatedAt` so work-round escalation keeps its round anchor.
        await this.#store.mutate(ownerId, (book) => ({
          book: {
            ...book,
            plans: book.plans.map((p) =>
              p.id === plan.id
                ? {
                    ...p,
                    trail: [
                      ...p.trail,
                      {
                        at: now,
                        by: IDENTITY_ID,
                        what: 'reminded' as const,
                        why: `[${tierLabel}] ${reason}`,
                        ...(deliveredMessageId ? { where: deliveredMessageId } : {}),
                      },
                    ],
                  }
                : p,
            ),
          },
          result: undefined,
        }));

        reminded.push(plan.id);
        escalated.push({ planId: plan.id, level: nextLevel, target: nextTarget });
      }

      // Persist patrol updates and prune entries for plans no longer in `doing`.
      await this.#store.mutatePatrol(ownerId, (entries) => {
        const next: Record<string, PatrolEntry> = {};
        let changed = false;
        for (const [id, entry] of Object.entries(entries)) {
          if (activeDoingIds.has(id)) {
            next[id] = entry;
          } else {
            changed = true;
          }
        }
        for (const [id, entry] of patrolUpdates.entries()) {
          next[id] = entry;
          changed = true;
        }
        return { entries: next, changed, result: undefined };
      });
    }

    return { ownersChecked: owners.length, autoStarted, reminded, escalated };
  }
}

export function resolveOwnerId(raw: string | undefined): string {
  const trimmed = raw?.trim();
  return trimmed || DEFAULT_OWNER_ID;
}

export interface ThreadArchiveLookup {
  readonly queriedIds: ReadonlySet<string>;
  readonly unavailable?: boolean;
}

function isThreadUnavailableOrArchived(
  threadId: string | undefined,
  threads: ReadonlyMap<string, ThreadSummary>,
  status?: ThreadArchiveLookup,
): boolean {
  if (!threadId) return false;
  const thread = threads.get(threadId);
  if (thread?.archived) return true;
  if (!thread && status) {
    if (status.unavailable) return true;
    if (status.queriedIds.has(threadId)) return true;
  }
  return false;
}

export function isPlanArchived(
  plan: Plan,
  threads: ReadonlyMap<string, ThreadSummary>,
  status?: ThreadArchiveLookup,
): boolean {
  return (
    isThreadUnavailableOrArchived(plan.homeThreadId, threads, status) ||
    isThreadUnavailableOrArchived(plan.atThreadId, threads, status)
  );
}

export function isDispatchTargetArchived(
  plan: Plan,
  threads: ReadonlyMap<string, ThreadSummary>,
  status?: ThreadArchiveLookup,
): boolean {
  return isThreadUnavailableOrArchived(plan.dispatch?.threadId, threads, status);
}

export function countActivePlansByMember(
  plans: readonly Plan[],
  threads: ReadonlyMap<string, ThreadSummary>,
  members?: ReadonlyMap<string, MemberSummary>,
  threadStatus?: ThreadArchiveLookup,
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const p of plans) {
    if (p.state === 'doing' && p.assignee && !isPlanArchived(p, threads, threadStatus)) {
      const canonical = resolveCanonicalMemberId(p.assignee, members) ?? p.assignee;
      counts.set(canonical, (counts.get(canonical) ?? 0) + 1);
    }
  }
  return counts;
}

export interface AutoStartHold {
  readonly code:
    | 'disabled'
    | 'archived'
    | 'no-trigger'
    | 'waiting-prerequisites'
    | 'waiting-time'
    | 'member-unavailable'
    | 'member-concurrency'
    | 'member-quota';
  readonly reason: string;
}

/**
 * Single source of truth for auto-start eligibility and human-readable hold reason,
 * shared by scheduler `tick()` and console ViewModel rendering.
 * Never extrapolates burn rates; quota check is only active when `autoStartQuotaPercent < 100`.
 */
export function evaluateAutoStartHold(input: {
  readonly plan: Plan;
  readonly planMap: ReadonlyMap<string, Plan>;
  readonly threadMap: ReadonlyMap<string, ThreadSummary>;
  readonly threadStatus?: ThreadArchiveLookup;
  readonly memberMap: ReadonlyMap<string, MemberSummary>;
  readonly activeCountByMember: ReadonlyMap<string, number>;
  readonly config: PlansConfig;
  readonly now: number;
}): AutoStartHold | undefined {
  const { plan, planMap, threadMap, threadStatus, memberMap, activeCountByMember, config, now } = input;
  if (!config.autoStart) {
    return { code: 'disabled', reason: '自动开工已关闭' };
  }
  if (isPlanArchived(plan, threadMap, threadStatus) || isDispatchTargetArchived(plan, threadMap, threadStatus)) {
    return { code: 'archived', reason: '关联对话已归档或不可用（自动开工静默）' };
  }
  const refs = planRefs(plan.dependencies);
  const dueAt = parseIsoTime(plan.when);
  if (refs.length === 0 && dueAt === undefined) {
    return { code: 'no-trigger', reason: '需设置前置依赖或计划时间才会自动开工' };
  }
  const missing = unmetPrerequisites(plan, planMap);
  if (missing.length > 0) {
    return { code: 'waiting-prerequisites', reason: `等待前置完成：${missing.join(', ')}` };
  }
  if (dueAt !== undefined && dueAt > now) {
    return { code: 'waiting-time', reason: `计划于 ${plan.when} 自动开工` };
  }
  const assignee = effectiveAutoStartAssignee(plan, memberMap);
  if (assignee) {
    const member = memberMap.get(assignee);
    const label = member?.displayName || member?.nickname || member?.name || `@${assignee}`;
    if (member && member.available === false) {
      return { code: 'member-unavailable', reason: `排队：${label} 当前不可用` };
    }
    const active = activeCountByMember.get(assignee) ?? 0;
    if (active >= config.autoStartPerMember) {
      return {
        code: 'member-concurrency',
        reason: `排队：${label} 已达并行上限（${active}/${config.autoStartPerMember}）`,
      };
    }
    if (
      config.autoStartQuotaPercent < 100 &&
      typeof member?.quotaPercent === 'number' &&
      member.quotaPercent >= config.autoStartQuotaPercent
    ) {
      return {
        code: 'member-quota',
        reason: `排队：${label} 额度已达高水位（${member.quotaPercent}% ≥ ${config.autoStartQuotaPercent}%）`,
      };
    }
  }
  return undefined;
}
