import { planRefs, unmetPrerequisites } from './dependencies.js';
import type { MemberSummary, ThreadSummary } from './host.js';
import {
  DEFAULT_CONFIG,
  DEFAULT_OWNER_ID,
  OPEN_STATES,
  deriveHandler,
  parseIsoTime,
  type EscalationLevel,
  type PatrolEntry,
  type Plan,
  type PlanState,
  type PlansConfig,
  type Step,
} from './model.js';
import {
  countActivePlansByMember,
  evaluateAutoStartHold,
  isPlanArchived,
  resolveCanonicalMemberId,
  type ThreadArchiveLookup,
} from './service.js';

export type BoardTab = 'later' | 'doing' | 'closed';
export type BesideTab = 'later' | 'doing' | 'closed';
export type BoardGroupBy = 'status' | 'thread' | 'project';
export type BoardViewMode = 'list' | 'lineage';
export type LaterBucket = 'ready' | 'conditions' | 'parked';
export type DoingBucket = 'owner' | 'stuck' | 'running' | 'member';
export type ClosedBucket = 'done' | 'dropped';

export interface LineageGraphNodeViewModel {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly text: string;
  readonly tip: string;
  readonly shape: 'card';
  readonly tone: 'idle' | 'live' | 'ok' | 'err';
  readonly on: boolean;
  readonly dim: boolean;
  readonly act: 'plugSet';
  readonly args: {
    readonly plugin: string;
    readonly k: 'viewMode';
    readonly v: 'list';
    readonly also: { readonly tab: BoardTab; readonly q: string };
  };
}

export interface LineageGraphEdgeViewModel {
  readonly from: readonly [number, number];
  readonly to: readonly [number, number];
  readonly dash?: string;
}

export interface LineageGraphViewModel {
  readonly label: string;
  readonly view: readonly [number, number, number, number];
  readonly nodes: readonly LineageGraphNodeViewModel[];
  readonly edges: readonly LineageGraphEdgeViewModel[];
  readonly legend?: {
    readonly items: readonly { readonly tone: string; readonly label: string }[];
  };
  readonly empty: string;
  readonly cycle: boolean;
}

export interface SelectOptionViewModel {
  readonly v: string;
  readonly label: string;
}

export interface TrailItemViewModel {
  readonly id: string;
  readonly title: string;
  readonly sub: string;
}

export interface AcceptanceRowViewModel {
  readonly id: string;
  readonly planId: string;
  readonly title: string;
  readonly sub: string;
  readonly stateLabel: string;
  readonly tone: '' | 'warn' | 'ok';
  readonly canPass: boolean;
  readonly canFail: boolean;
  readonly canReset: boolean;
}

export interface PlanRowViewModel {
  readonly id: string;
  readonly title: string;
  readonly rawTitle: string;
  readonly rawDescription: string;
  readonly rawAssignee: string;
  readonly rawDependencies: string;
  readonly editMemberIds: readonly string[];
  readonly editMemberOptions: readonly SelectOptionViewModel[];
  readonly sub: string;
  readonly meta: string;
  readonly state: PlanState;
  readonly stateLabel: string;
  readonly createdByLabel: string;
  readonly assigneeLabel: string;
  readonly handlerLabel: string;
  readonly roleBadge: string;
  readonly threadLabel: string;
  readonly tone: '' | 'warn' | 'ok';
  readonly laterBucket?: LaterBucket;
  readonly doingBucket?: DoingBucket;
  readonly closedBucket?: ClosedBucket;
  readonly escalationLevel: EscalationLevel;
  readonly canStart: boolean;
  readonly canDone: boolean;
  readonly canDiscuss: boolean;
  readonly discussLabel: string;
  readonly discussThreadId?: string;
  readonly canReopen: boolean;
  readonly canDefer: boolean;
  readonly canSetWaiting: boolean;
  readonly canClearWaiting: boolean;
  readonly canDrop: boolean;
  readonly isBlocked: boolean;
  readonly isLegacy: boolean;
  readonly pinned: boolean;
  readonly autoStartHoldReason?: string;
  readonly detailText: string;
  readonly hasAcceptance: boolean;
  readonly acceptanceItems: readonly AcceptanceRowViewModel[];
  readonly hasTrail: boolean;
  readonly trail: readonly TrailItemViewModel[];
}

export interface BoardGroupViewModel {
  readonly id: string;
  readonly title: string;
  readonly count: number;
  readonly items: readonly PlanRowViewModel[];
}

export interface BoardCountsViewModel {
  readonly open: number;
  readonly later: number;
  readonly doing: number;
  readonly done: number;
  readonly dropped: number;
  readonly closed: number;
  readonly all: number;
  readonly ownerWaiting: number;
  readonly stuck: number;
  readonly attention: number;
  readonly blocked: number;
  readonly legacyImported: number;
}

export interface BoardViewModel {
  readonly tab: BoardTab;
  readonly query: string;
  readonly groupBy: BoardGroupBy;
  readonly groupByOptions: readonly SelectOptionViewModel[];
  readonly viewMode: BoardViewMode;
  readonly nextViewMode: BoardViewMode;
  readonly showList: boolean;
  readonly showGraph: boolean;
  readonly switchViewLabel: string;
  readonly memberFilter: string;
  readonly memberFilterOptions: readonly SelectOptionViewModel[];
  readonly scope: string;
  readonly scopeOptions: readonly SelectOptionViewModel[];
  readonly hasFilters: boolean;
  readonly summaryLine: string;
  readonly doingSummary: string;
  readonly tabLater: boolean;
  readonly tabDoing: boolean;
  readonly tabClosed: boolean;
  readonly hasAttention: boolean;
  readonly counts: BoardCountsViewModel;
  readonly memberIds: readonly string[];
  readonly memberOptions: readonly SelectOptionViewModel[];
  readonly waitingOptions: readonly SelectOptionViewModel[];
  readonly graph: LineageGraphViewModel | null;
  readonly graphCycle: boolean;
  readonly groups: readonly BoardGroupViewModel[];
  readonly items: readonly PlanRowViewModel[];
}

export interface BesideViewModel {
  readonly hasThread: boolean;
  readonly noThread: boolean;
  readonly tab: BesideTab;
  readonly query: string;
  readonly threadId: string;
  readonly threadTitle: string;
  readonly laterCount: number;
  readonly doingCount: number;
  readonly closedCount: number;
  readonly attentionCount: number;
  readonly memberIds: readonly string[];
  readonly memberOptions: readonly SelectOptionViewModel[];
  readonly waitingOptions: readonly SelectOptionViewModel[];
  readonly groups: readonly BoardGroupViewModel[];
  readonly items: readonly PlanRowViewModel[];
}

const STATE_LABELS: Record<PlanState, string> = {
  later: '规划',
  doing: '进行中',
  done: '做完',
  dropped: '不做了',
};

const LATER_BUCKET_LABELS: Record<LaterBucket, string> = {
  ready: '可开工',
  conditions: '等条件',
  parked: '先不做',
};

const DOING_BUCKET_LABELS: Record<DoingBucket, string> = {
  owner: '等你',
  stuck: '卡住',
  running: '在跑',
  member: '等成员',
};

const CLOSED_BUCKET_LABELS: Record<ClosedBucket, string> = {
  done: '做完',
  dropped: '不做了',
};

const STEP_LABELS: Record<Step['what'], string> = {
  noted: '登记规划',
  started: '开始执行',
  done: '结项完成',
  dropped: '取消放弃',
  reopened: '退回/重开',
  retitled: '修改标题',
  moved: '移动归属',
  suspended: '历史暂挂',
  resumed: '历史恢复',
  waiting: '交接等待',
  continued: '解除等待',
  reminded: '巡检升级',
  checked: '验收记录',
  imported: '旧 Backlog 导入',
  sourceCorrected: '订正出处',
};

interface MemberChoices {
  readonly memberIds: readonly string[];
  readonly memberOptions: readonly SelectOptionViewModel[];
  readonly waitingOptions: readonly SelectOptionViewModel[];
}

export function formatPlanReference(plan: Pick<Plan, 'id' | 'title'>): string {
  const label =
    String(plan.title || plan.id)
      .replace(/\[/g, '［')
      .replace(/\]/g, '］')
      .replace(/\s+/g, ' ')
      .trim() || plan.id;
  return `[${label}](#plans/${plan.id})`;
}

export function resolvePlanDiscussTarget(plan: Plan): {
  readonly threadId?: string;
  readonly isWorkThread: boolean;
  readonly label: string;
} {
  const workThreadId = plan.state !== 'later' ? plan.atThreadId?.trim() || undefined : undefined;
  const homeThreadId = plan.homeThreadId?.trim() || plan.from.threadId?.trim() || undefined;
  const threadId = workThreadId ?? homeThreadId;
  if (!threadId) {
    return { isWorkThread: false, label: '' };
  }
  return {
    threadId,
    isWorkThread: Boolean(workThreadId),
    label: workThreadId ? '去承接对话并引用规划' : '去归属对话并引用规划',
  };
}

function formatTime(ts: number): string {
  const date = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatMemberName(
  rawId: string | undefined,
  members: ReadonlyMap<string, MemberSummary>,
  emptyFallback: string,
): string {
  if (!rawId) return emptyFallback;
  if (rawId === DEFAULT_OWNER_ID) return '机主';
  const canonical = resolveCanonicalMemberId(rawId, members);
  const member = canonical ? members.get(canonical) : undefined;
  return member?.displayName || member?.nickname || member?.name || `@${rawId}`;
}

function formatMemberOptionLabel(member: MemberSummary, id: string): string {
  const primary = member.displayName?.trim() || member.nickname?.trim() || member.name?.trim() || id;
  const rawHandle = member.handle?.trim();
  const handle = rawHandle ? (rawHandle.startsWith('@') ? rawHandle : `@${rawHandle}`) : `@${id}`;
  return primary === handle ? primary : `${primary} (${handle})`;
}

function buildMemberChoices(members: ReadonlyMap<string, MemberSummary>): MemberChoices {
  const memberIds: string[] = [];
  const rosterOptions: SelectOptionViewModel[] = [];
  for (const [id, member] of members.entries()) {
    if (member.available === false) continue;
    memberIds.push(id);
    rosterOptions.push({ v: id, label: formatMemberOptionLabel(member, id) });
  }
  return {
    memberIds,
    memberOptions: [{ v: '', label: '不指派' }, ...rosterOptions],
    waitingOptions: [{ v: DEFAULT_OWNER_ID, label: '机主 (@owner)' }, ...rosterOptions],
  };
}

export function classifyLaterBucket(
  plan: Plan,
  planMap: ReadonlyMap<string, Plan>,
  now: number,
): LaterBucket {
  const refs = planRefs(plan.dependencies);
  const dueAt = parseIsoTime(plan.when);
  const hasPrereqs = refs.length > 0;
  const hasWhen = dueAt !== undefined;
  if (hasPrereqs || hasWhen) {
    const missing = unmetPrerequisites(plan, planMap);
    const prereqsMet = missing.length === 0;
    const timeMet = dueAt === undefined || dueAt <= now;
    if (prereqsMet && timeMet) return 'ready';
    return 'conditions';
  }
  if (plan.trigger?.trim() || plan.dependencies?.trim() || plan.when?.trim()) {
    return 'conditions';
  }
  return 'parked';
}

export function classifyDoingBucket(
  plan: Plan,
  members: ReadonlyMap<string, MemberSummary>,
  patrol: PatrolEntry | undefined,
  config: PlansConfig,
  now: number,
): DoingBucket {
  const rawHandler = deriveHandler(plan);
  const canonicalHandler =
    rawHandler === DEFAULT_OWNER_ID
      ? DEFAULT_OWNER_ID
      : resolveCanonicalMemberId(rawHandler, members);
  if (canonicalHandler === DEFAULT_OWNER_ID) return 'owner';

  const escalationLevel = patrol?.level ?? 0;
  const stallMs = config.stallMinutes * 60_000;
  if (escalationLevel >= 2) return 'stuck';

  if (plan.waiting) {
    const waitMember = canonicalHandler ? members.get(canonicalHandler) : undefined;
    if (waitMember && waitMember.available === false) return 'stuck';
    if (plan.waiting.until !== undefined) {
      if (now >= plan.waiting.until && now - plan.waiting.until >= stallMs) return 'stuck';
    } else if (now - plan.waiting.since >= stallMs) {
      return 'stuck';
    }
    return 'member';
  }

  const assigneeMember = canonicalHandler ? members.get(canonicalHandler) : undefined;
  if (assigneeMember && assigneeMember.available === false) return 'stuck';
  if (escalationLevel >= 1) return 'stuck';
  return 'running';
}

function toRow(
  plan: Plan,
  threads: ReadonlyMap<string, ThreadSummary>,
  members: ReadonlyMap<string, MemberSummary>,
  context: {
    readonly planMap: ReadonlyMap<string, Plan>;
    readonly threadStatus?: ThreadArchiveLookup;
    readonly activeCountByMember: ReadonlyMap<string, number>;
    readonly patrolEntries: Readonly<Record<string, PatrolEntry>>;
    readonly memberChoices: MemberChoices;
    readonly config: PlansConfig;
    readonly now: number;
  },
): PlanRowViewModel {
  const threadId = plan.atThreadId ?? plan.homeThreadId ?? plan.from.threadId;
  const thread = threadId ? threads.get(threadId) : undefined;
  const threadLabel = thread?.title?.trim() || threadId || '未关联对话';

  const canonicalAssignee = resolveCanonicalMemberId(plan.assignee, members);
  const member = canonicalAssignee ? members.get(canonicalAssignee) : undefined;
  const rawAssignee = canonicalAssignee ?? plan.assignee ?? '';
  const createdByLabel = formatMemberName(plan.createdBy, members, '机主');
  const assigneeLabel = formatMemberName(plan.assignee, members, '未指派');
  const rawHandler = deriveHandler(plan);
  const handlerLabel = formatMemberName(rawHandler, members, assigneeLabel);
  const roleBadge =
    plan.state === 'doing' && plan.waiting
      ? `等 ${handlerLabel} · 负责 ${assigneeLabel}`
      : plan.state === 'doing'
        ? handlerLabel
        : assigneeLabel;

  const needsExtraAssignee =
    Boolean(rawAssignee) && !context.memberChoices.memberIds.includes(rawAssignee);
  const editMemberIds = needsExtraAssignee
    ? [...context.memberChoices.memberIds, rawAssignee]
    : context.memberChoices.memberIds;
  const editMemberOptions = needsExtraAssignee
    ? [
        ...context.memberChoices.memberOptions,
        {
          v: rawAssignee,
          label: member ? formatMemberOptionLabel(member, rawAssignee) : assigneeLabel,
        },
      ]
    : context.memberChoices.memberOptions;

  const archived = isPlanArchived(plan, threads, context.threadStatus);
  const patrol = plan.state === 'doing' ? context.patrolEntries[plan.id] : undefined;
  const escalationLevel: EscalationLevel = patrol?.level ?? 0;

  const laterBucket =
    plan.state === 'later' ? classifyLaterBucket(plan, context.planMap, context.now) : undefined;
  const doingBucket =
    plan.state === 'doing'
      ? classifyDoingBucket(plan, members, patrol, context.config, context.now)
      : undefined;
  const closedBucket: ClosedBucket | undefined =
    plan.state === 'done' ? 'done' : plan.state === 'dropped' ? 'dropped' : undefined;

  let autoStartHoldReason: string | undefined;
  if (plan.state === 'later' && plan.dispatch) {
    const hold = evaluateAutoStartHold({
      plan,
      planMap: context.planMap,
      threadMap: threads,
      threadStatus: context.threadStatus,
      memberMap: members,
      activeCountByMember: context.activeCountByMember,
      config: context.config,
      now: context.now,
    });
    if (hold && hold.code !== 'no-trigger') {
      autoStartHoldReason = hold.reason;
    }
  }

  const subParts: string[] = [];
  if (archived) {
    subParts.push('已静默（关联对话已归档或不可用）');
  } else if (plan.state === 'doing') {
    if (plan.waiting) {
      subParts.push(`等待 ${handlerLabel}（${plan.waiting.why}）`);
    }
    if (escalationLevel >= 1) {
      subParts.push(`巡检已升级至第 ${escalationLevel} 档`);
    }
  } else if (autoStartHoldReason) {
    subParts.push(autoStartHoldReason);
  }
  if (plan.description) {
    const firstLine = plan.description.split('\n')[0]!.trim();
    if (firstLine) subParts.push(firstLine.length > 96 ? `${firstLine.slice(0, 95)}…` : firstLine);
  }
  const refs = planRefs(plan.dependencies);
  if (refs.length > 0) subParts.push(`前置：${refs.join(', ')}`);
  if (plan.acceptance?.length) {
    const passed = plan.acceptance.filter((a) => a.state === 'passed').length;
    subParts.push(`验收 ${passed}/${plan.acceptance.length}`);
  }
  if (plan.legacy?.source === 'legacy-backlog') {
    subParts.push(
      plan.legacy.projectId ? `旧 Backlog · ${plan.legacy.projectId}` : '旧 Backlog 导入',
    );
  }

  const stateLabel =
    doingBucket !== undefined
      ? DOING_BUCKET_LABELS[doingBucket]
      : laterBucket !== undefined
        ? LATER_BUCKET_LABELS[laterBucket]
        : STATE_LABELS[plan.state];
  const unmetAcceptanceCount = (plan.acceptance ?? []).filter((a) => a.state !== 'passed').length;
  const isOpen = OPEN_STATES.includes(plan.state);
  const tone: '' | 'warn' | 'ok' =
    doingBucket === 'owner' || doingBucket === 'stuck' || (plan.state === 'later' && Boolean(autoStartHoldReason))
      ? 'warn'
      : plan.state === 'done'
        ? 'ok'
        : '';

  const detailParts: string[] = [
    `编号：${plan.id}`,
    `对话：${threadLabel}`,
    `登记人：${createdByLabel}`,
    `负责人：${assigneeLabel}`,
    ...(plan.state === 'doing' ? [`当前处理人：${handlerLabel}`] : []),
    `更新于：${formatTime(plan.updatedAt)}`,
  ];
  if (plan.when) detailParts.push(`计划时间：${plan.when}`);
  if (plan.description) detailParts.push(`说明：${plan.description}`);
  if (plan.dependencies) detailParts.push(`依赖：${plan.dependencies}`);
  if (plan.waiting) {
    detailParts.push(`当前交接等待 #${plan.waiting.seq}：等 ${handlerLabel}（${plan.waiting.why}）`);
  }
  if (escalationLevel >= 1) {
    detailParts.push(`巡检状态：已达第 ${escalationLevel} 档`);
  }
  if (plan.acceptance?.length) {
    const summary = plan.acceptance
      .map((a) => `[${a.state === 'passed' ? '✓' : a.state === 'failed' ? '✗' : '·'} ${a.by}] ${a.entry}：${a.result}`)
      .join('；');
    detailParts.push(`验收项：${summary}`);
  }

  const acceptanceItems: AcceptanceRowViewModel[] = (plan.acceptance ?? []).map((item) => ({
    id: item.id,
    planId: plan.id,
    title: `[${item.by}] ${item.entry}：${item.action}`,
    sub: `期望：${item.result}${item.checked?.note ? ` · ${item.checked.note}` : ''}`,
    stateLabel: item.state === 'passed' ? '已通过' : item.state === 'failed' ? '未通过' : '待验',
    tone: item.state === 'passed' ? 'ok' : item.state === 'failed' ? 'warn' : '',
    canPass: isOpen && item.state !== 'passed',
    canFail: isOpen && item.state !== 'failed',
    canReset: isOpen && item.state !== 'pending',
  }));

  const recentTrail = [...plan.trail]
    .slice(-5)
    .reverse()
    .map((step, idx): TrailItemViewModel => ({
      id: `${plan.id}-step-${idx}`,
      title: `${STEP_LABELS[step.what] ?? step.what}${step.why ? ` · ${step.why}` : ''}`,
      sub: `${formatMemberName(step.by, members, step.by)} · ${formatTime(step.at)}`,
    }));

  const discuss = resolvePlanDiscussTarget(plan);
  return {
    id: plan.id,
    title: plan.pinned ? `★ ${plan.title}` : plan.title,
    rawTitle: plan.title,
    rawDescription: plan.description ?? '',
    rawAssignee,
    rawDependencies: plan.dependencies ?? '',
    editMemberIds,
    editMemberOptions,
    sub: subParts.join(' · ') || threadLabel,
    meta: `${stateLabel} · ${roleBadge} · ${formatTime(plan.updatedAt)}`,
    state: plan.state,
    stateLabel,
    createdByLabel,
    assigneeLabel,
    handlerLabel,
    roleBadge,
    threadLabel,
    tone,
    ...(laterBucket ? { laterBucket } : {}),
    ...(doingBucket ? { doingBucket } : {}),
    ...(closedBucket ? { closedBucket } : {}),
    escalationLevel,
    canStart: plan.state === 'later',
    canDone: isOpen && unmetAcceptanceCount === 0,
    canDiscuss: Boolean(discuss.threadId),
    discussLabel: discuss.label,
    ...(discuss.threadId ? { discussThreadId: discuss.threadId } : {}),
    canReopen: !isOpen,
    canDefer: plan.state === 'doing',
    canSetWaiting: plan.state === 'doing' && !plan.waiting,
    canClearWaiting: plan.state === 'doing' && Boolean(plan.waiting),
    canDrop: isOpen,
    isBlocked: doingBucket === 'owner' || doingBucket === 'stuck' || Boolean(plan.waiting),
    isLegacy: plan.legacy?.source === 'legacy-backlog',
    pinned: Boolean(plan.pinned),
    ...(autoStartHoldReason ? { autoStartHoldReason } : {}),
    detailText: detailParts.join(' · '),
    hasAcceptance: acceptanceItems.length > 0,
    acceptanceItems,
    hasTrail: recentTrail.length > 0,
    trail: recentTrail,
  };
}

function buildGroupsForTab(tab: BoardTab, rows: readonly PlanRowViewModel[]): BoardGroupViewModel[] {
  if (tab === 'later') {
    const order: readonly LaterBucket[] = ['ready', 'conditions', 'parked'];
    return order
      .map((bucket) => {
        const items = rows.filter((r) => r.laterBucket === bucket);
        return { id: `later-${bucket}`, title: LATER_BUCKET_LABELS[bucket], count: items.length, items };
      })
      .filter((g) => g.items.length > 0);
  }
  if (tab === 'doing') {
    const order: readonly DoingBucket[] = ['owner', 'stuck', 'running', 'member'];
    return order
      .map((bucket) => {
        const items = rows.filter((r) => r.doingBucket === bucket);
        return { id: `doing-${bucket}`, title: DOING_BUCKET_LABELS[bucket], count: items.length, items };
      })
      .filter((g) => g.items.length > 0);
  }
  const order: readonly ClosedBucket[] = ['done', 'dropped'];
  return order
    .map((bucket) => {
      const items = rows.filter((r) => r.closedBucket === bucket);
      return { id: `closed-${bucket}`, title: CLOSED_BUCKET_LABELS[bucket], count: items.length, items };
    })
    .filter((g) => g.items.length > 0);
}

export function normalizeBoardTab(raw: string | undefined): BoardTab {
  switch (raw) {
    case 'doing':
    case 'blocked':
      return 'doing';
    case 'closed':
      return 'closed';
    default:
      return 'later';
  }
}

export function normalizeBesideTab(raw: string | undefined): BesideTab {
  return normalizeBoardTab(raw);
}

const PLUGIN_ID = 'official.plans';

const GRAPH_STATE_TONES: Record<PlanState, 'idle' | 'live' | 'ok' | 'err'> = {
  later: 'idle',
  doing: 'live',
  done: 'ok',
  dropped: 'err',
};

const GRAPH_STATE_LABELS: Record<PlanState, string> = {
  later: '规划',
  doing: '进行中',
  done: '做完',
  dropped: '不做了',
};

function boardTabOfState(state: PlanState): BoardTab {
  if (state === 'later') return 'later';
  if (state === 'doing') return 'doing';
  return 'closed';
}

export function normalizeGroupBy(raw: string | undefined): BoardGroupBy {
  if (raw === 'thread' || raw === 'project') return raw;
  return 'status';
}

export function normalizeViewMode(raw: string | undefined): BoardViewMode {
  return raw === 'lineage' ? 'lineage' : 'list';
}

function projectDisplayName(projectPath: string | undefined): string {
  const trimmed = projectPath?.trim();
  if (!trimmed) return '未绑定项目';
  const normalized = trimmed.replace(/[\\/]+$/, '');
  const parts = normalized.split(/[\\/]/).filter(Boolean);
  return parts.at(-1) || normalized;
}

function truncateGraphLabel(text: string, maxChars = 12): string {
  const chars = [...text.trim()];
  return chars.length > maxChars ? `${chars.slice(0, maxChars - 1).join('')}…` : chars.join('');
}

function planMatchesQuery(row: PlanRowViewModel, plan: Plan, queryLower: string): boolean {
  if (!queryLower) return true;
  const hay = [
    row.id,
    row.rawTitle,
    row.rawDescription,
    row.rawAssignee,
    row.assigneeLabel,
    row.handlerLabel,
    row.createdByLabel,
    row.rawDependencies,
    row.threadLabel,
    plan.projectPath,
    row.sub,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return hay.includes(queryLower);
}

function planMatchesMember(
  plan: Plan,
  memberFilter: string,
  members: ReadonlyMap<string, MemberSummary>,
): boolean {
  if (!memberFilter) return true;
  const canonicalFilter =
    memberFilter === DEFAULT_OWNER_ID
      ? DEFAULT_OWNER_ID
      : resolveCanonicalMemberId(memberFilter, members) ?? memberFilter;
  const resolveId = (raw: string | undefined): string | undefined => {
    if (!raw) return undefined;
    if (raw === DEFAULT_OWNER_ID) return DEFAULT_OWNER_ID;
    return resolveCanonicalMemberId(raw, members) ?? raw;
  };
  const candidates = [
    resolveId(plan.assignee),
    resolveId(deriveHandler(plan)),
    resolveId(plan.waiting?.on),
    resolveId(plan.createdBy),
  ];
  return candidates.includes(canonicalFilter);
}

function planMatchesScope(plan: Plan, scope: string, currentThreadId?: string): boolean {
  if (!scope || scope === 'all') return true;
  if (scope === 'current') {
    if (!currentThreadId) return true;
    return (
      plan.homeThreadId === currentThreadId ||
      plan.atThreadId === currentThreadId ||
      plan.from.threadId === currentThreadId
    );
  }
  if (scope.startsWith('thread:')) {
    const targetId = scope.slice('thread:'.length);
    return (
      plan.homeThreadId === targetId ||
      plan.atThreadId === targetId ||
      plan.from.threadId === targetId
    );
  }
  if (scope.startsWith('project:')) {
    const targetProject = scope.slice('project:'.length);
    return (plan.projectPath?.trim() ?? '') === targetProject;
  }
  return true;
}

function buildGroupsByThread(
  visible: readonly { readonly row: PlanRowViewModel; readonly plan: Plan }[],
): BoardGroupViewModel[] {
  const byKey = new Map<string, { title: string; items: PlanRowViewModel[] }>();
  for (const { row, plan } of visible) {
    const threadId = plan.atThreadId ?? plan.homeThreadId ?? plan.from.threadId ?? '__none__';
    const title = row.threadLabel || (threadId === '__none__' ? '未关联对话' : threadId);
    const existing = byKey.get(threadId);
    if (existing) existing.items.push(row);
    else byKey.set(threadId, { title, items: [row] });
  }
  return [...byKey.entries()]
    .sort((a, b) => b[1].items.length - a[1].items.length || a[1].title.localeCompare(b[1].title))
    .map(([key, bucket]) => ({
      id: `thread-${key}`,
      title: bucket.title,
      count: bucket.items.length,
      items: bucket.items,
    }));
}

function buildGroupsByProject(
  visible: readonly { readonly row: PlanRowViewModel; readonly plan: Plan }[],
): BoardGroupViewModel[] {
  const byKey = new Map<string, { title: string; items: PlanRowViewModel[] }>();
  for (const { row, plan } of visible) {
    const projectKey = plan.projectPath?.trim() || '__none__';
    const title = projectDisplayName(plan.projectPath);
    const existing = byKey.get(projectKey);
    if (existing) existing.items.push(row);
    else byKey.set(projectKey, { title, items: [row] });
  }
  return [...byKey.entries()]
    .sort((a, b) => b[1].items.length - a[1].items.length || a[1].title.localeCompare(b[1].title))
    .map(([key, bucket]) => ({
      id: `project-${key}`,
      title: bucket.title,
      count: bucket.items.length,
      items: bucket.items,
    }));
}

export function buildLineageGraph(input: {
  readonly allPlans: readonly Plan[];
  readonly matchedIds: ReadonlySet<string>;
  readonly highlight: boolean;
  readonly threads: ReadonlyMap<string, ThreadSummary>;
  readonly members: ReadonlyMap<string, MemberSummary>;
}): LineageGraphViewModel {
  const columnGap = 184;
  const rowGap = 56;
  const byId = new Map(input.allPlans.map((p) => [p.id, p]));
  const parents = new Map<string, string[]>();
  const children = new Map<string, string[]>();
  for (const p of input.allPlans) {
    const refs = planRefs(p.dependencies).filter((id) => byId.has(id));
    parents.set(p.id, refs);
    children.set(p.id, []);
  }
  for (const [id, refs] of parents) {
    for (const ref of refs) {
      children.get(ref)?.push(id);
    }
  }

  const placed = new Set<string>();
  const nodes: LineageGraphNodeViewModel[] = [];
  const edges: LineageGraphEdgeViewModel[] = [];
  let width = 460;
  let height = 16;
  let cycle = false;

  for (const id of input.matchedIds) {
    if (placed.has(id)) continue;
    const hasLink = (parents.get(id)?.length ?? 0) > 0 || (children.get(id)?.length ?? 0) > 0;
    if (!hasLink) continue;

    const component: string[] = [id];
    placed.add(id);
    for (let i = 0; i < component.length; i += 1) {
      const key = component[i]!;
      for (const near of [...(parents.get(key) ?? []), ...(children.get(key) ?? [])]) {
        if (placed.has(near)) continue;
        placed.add(near);
        component.push(near);
      }
    }

    const pending = new Map(component.map((key) => [key, parents.get(key)?.length ?? 0]));
    const depth = new Map<string, number>();
    const ready = component.filter((key) => (pending.get(key) ?? 0) === 0);
    let maxDepth = 0;
    for (let i = 0; i < ready.length; i += 1) {
      const key = ready[i]!;
      const nextDepth = (depth.get(key) ?? 0) + 1;
      maxDepth = Math.max(maxDepth, nextDepth - 1);
      for (const child of children.get(key) ?? []) {
        if (!pending.has(child)) continue;
        depth.set(child, Math.max(depth.get(child) ?? 0, nextDepth));
        const rem = (pending.get(child) ?? 1) - 1;
        pending.set(child, rem);
        if (rem === 0) ready.push(child);
      }
    }
    if (ready.length < component.length) cycle = true;

    const columns = new Map<number, string[]>();
    for (const key of component) {
      const rank = (pending.get(key) ?? 0) === 0 ? (depth.get(key) ?? 0) : maxDepth + 1;
      const col = columns.get(rank) ?? [];
      col.push(key);
      columns.set(rank, col);
    }

    const rowsCount = Math.max(...[...columns.values()].map((keys) => keys.length), 1);
    const points = new Map<string, { x: number; y: number }>();
    for (const [column, keys] of [...columns.entries()].sort((a, b) => a[0] - b[0])) {
      width = Math.max(width, 176 + column * columnGap);
      keys.forEach((key, rowIdx) => {
        const plan = byId.get(key)!;
        const x = 84 + column * columnGap;
        const y = height + 24 + (rowIdx + (rowsCount - keys.length) / 2) * rowGap;
        points.set(key, { x, y });
        const threadId = plan.atThreadId ?? plan.homeThreadId ?? plan.from.threadId;
        const threadLabel = threadId ? input.threads.get(threadId)?.title?.trim() || threadId : '';
        const handlerId = deriveHandler(plan);
        const handlerLabel = handlerId ? formatMemberName(handlerId, input.members, '') : '';
        nodes.push({
          id: key,
          x,
          y,
          text: truncateGraphLabel(plan.title),
          tip: [plan.title, GRAPH_STATE_LABELS[plan.state], threadLabel, handlerLabel]
            .filter(Boolean)
            .join(' · '),
          shape: 'card',
          tone: GRAPH_STATE_TONES[plan.state],
          on: input.highlight && input.matchedIds.has(key),
          dim: input.highlight && !input.matchedIds.has(key),
          act: 'plugSet',
          args: {
            plugin: PLUGIN_ID,
            k: 'viewMode',
            v: 'list',
            also: { tab: boardTabOfState(plan.state), q: key },
          },
        });
      });
    }

    for (const key of component) {
      for (const parent of parents.get(key) ?? []) {
        if (parent === key) continue;
        const a = points.get(parent);
        const b = points.get(key);
        if (!a || !b) continue;
        const horizontal = a.x !== b.x;
        const direction = Math.sign(b.y - a.y) || 1;
        edges.push({
          from: horizontal ? [a.x + 76, a.y] : [a.x, a.y + direction * 18],
          to: horizontal ? [b.x - 70, b.y] : [b.x, b.y - direction * 18],
          ...(horizontal ? {} : { dash: '4 3' }),
        });
      }
    }

    height += rowsCount * rowGap + 24;
  }

  return {
    label: '规划谱系图',
    view: [0, 0, width, Math.max(160, height)],
    nodes,
    edges,
    ...(nodes.length > 0
      ? {
          legend: {
            items: (Object.keys(GRAPH_STATE_TONES) as PlanState[]).map((state) => ({
              tone: GRAPH_STATE_TONES[state],
              label: GRAPH_STATE_LABELS[state],
            })),
          },
        }
      : {}),
    empty: '当前筛选范围内没有规划前置依赖关系。',
    cycle,
  };
}

export function buildBoardViewModel(input: {
  readonly allPlans: readonly Plan[];
  readonly tab: BoardTab;
  readonly query: string;
  readonly groupBy?: BoardGroupBy;
  readonly viewMode?: BoardViewMode;
  readonly memberFilter?: string;
  readonly scope?: string;
  readonly currentThreadId?: string;
  readonly threads: ReadonlyMap<string, ThreadSummary>;
  readonly threadStatus?: ThreadArchiveLookup;
  readonly members: ReadonlyMap<string, MemberSummary>;
  readonly patrolEntries?: Readonly<Record<string, PatrolEntry>>;
  readonly config?: PlansConfig;
  readonly now?: number;
}): BoardViewModel {
  const now = input.now ?? Date.now();
  const config = input.config ?? DEFAULT_CONFIG;
  const patrolEntries = input.patrolEntries ?? {};
  const groupBy = input.groupBy ?? 'status';
  const viewMode = input.viewMode ?? 'list';
  const memberFilter = input.memberFilter?.trim() ?? '';
  const scope = input.scope?.trim() || 'all';
  const currentThreadId = input.currentThreadId?.trim() || undefined;
  const memberChoices = buildMemberChoices(input.members);
  const activeCountByMember = countActivePlansByMember(
    input.allPlans,
    input.threads,
    input.members,
    input.threadStatus,
  );
  const rowContext = {
    planMap: new Map(input.allPlans.map((p) => [p.id, p])),
    threadStatus: input.threadStatus,
    activeCountByMember,
    patrolEntries,
    memberChoices,
    config,
    now,
  };

  const sortedPairs = [...input.allPlans]
    .sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      return b.updatedAt - a.updatedAt;
    })
    .map((plan) => ({ plan, row: toRow(plan, input.threads, input.members, rowContext) }));

  const q = input.query.trim().toLowerCase();
  const scopedPairs = sortedPairs.filter(
    ({ plan }) =>
      planMatchesScope(plan, scope, currentThreadId) &&
      planMatchesMember(plan, memberFilter, input.members),
  );
  const matchedPairs = q
    ? scopedPairs.filter(({ plan, row }) => planMatchesQuery(row, plan, q))
    : scopedPairs;

  const laterCount = scopedPairs.filter(({ row }) => row.state === 'later').length;
  const doingPairs = scopedPairs.filter(({ row }) => row.state === 'doing');
  const doingCount = doingPairs.length;
  const doneCount = scopedPairs.filter(({ row }) => row.state === 'done').length;
  const droppedCount = scopedPairs.filter(({ row }) => row.state === 'dropped').length;
  const ownerWaiting = doingPairs.filter(({ row }) => row.doingBucket === 'owner').length;
  const stuckCount = doingPairs.filter(({ row }) => row.doingBucket === 'stuck').length;
  const runningCount = doingPairs.filter(({ row }) => row.doingBucket === 'running').length;
  const memberWaiting = doingPairs.filter(({ row }) => row.doingBucket === 'member').length;
  const attentionCount = ownerWaiting + stuckCount;
  const blockedCount = doingPairs.filter(({ row }) => row.isBlocked).length;
  const legacyCount = scopedPairs.filter(({ row }) => row.isLegacy).length;

  const counts: BoardCountsViewModel = {
    open: laterCount + doingCount,
    later: laterCount,
    doing: doingCount,
    done: doneCount,
    dropped: droppedCount,
    closed: doneCount + droppedCount,
    all: scopedPairs.length,
    ownerWaiting,
    stuck: stuckCount,
    attention: attentionCount,
    blocked: blockedCount,
    legacyImported: legacyCount,
  };

  const doingAlertParts: string[] = [];
  if (ownerWaiting > 0) doingAlertParts.push(`等你 ${ownerWaiting}`);
  if (stuckCount > 0) doingAlertParts.push(`卡住 ${stuckCount}`);
  const summaryParts = [
    `规划 ${laterCount}`,
    doingAlertParts.length > 0
      ? `进行中 ${doingCount}（${doingAlertParts.join(' · ')}）`
      : `进行中 ${doingCount}`,
    `已结项 ${counts.closed}`,
    ...(legacyCount > 0 ? [`旧 Backlog ${legacyCount}`] : []),
  ];

  const memberLoads = new Map<string, number>();
  for (const { plan } of doingPairs) {
    if (!plan.assignee) continue;
    const label = formatMemberName(plan.assignee, input.members, '');
    memberLoads.set(label, (memberLoads.get(label) ?? 0) + 1);
  }
  const loadText = [...memberLoads.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([name, n]) => `${name} ${n}`)
    .join(' · ');
  const doingSummary =
    viewMode === 'list' && input.tab === 'doing' && doingCount > 0
      ? [
          [
            ownerWaiting > 0 ? `等你 ${ownerWaiting}` : '',
            stuckCount > 0 ? `卡住 ${stuckCount}` : '',
            runningCount > 0 ? `在跑 ${runningCount}` : '',
            memberWaiting > 0 ? `等成员 ${memberWaiting}` : '',
          ]
            .filter(Boolean)
            .join(' · '),
          loadText ? `成员负载：${loadText}` : '',
        ]
          .filter(Boolean)
          .join('　｜　')
      : '';

  const tabPairs = matchedPairs.filter(({ row }) => {
    if (input.tab === 'later') return row.state === 'later';
    if (input.tab === 'doing') return row.state === 'doing';
    return !OPEN_STATES.includes(row.state);
  });

  const groups =
    groupBy === 'thread'
      ? buildGroupsByThread(tabPairs)
      : groupBy === 'project'
        ? buildGroupsByProject(tabPairs)
        : buildGroupsForTab(
            input.tab,
            tabPairs.map(({ row }) => row),
          );
  const items = groups.flatMap((g) => g.items);

  const scopeOptions: SelectOptionViewModel[] = [{ v: 'all', label: '全部范围' }];
  if (currentThreadId) {
    const title = input.threads.get(currentThreadId)?.title?.trim() || currentThreadId;
    scopeOptions.push({ v: 'current', label: `当前对话 · ${title}` });
  }
  const projectSet = new Set<string>();
  for (const p of input.allPlans) {
    const projectPath = p.projectPath?.trim();
    if (projectPath) projectSet.add(projectPath);
  }
  for (const projectPath of [...projectSet].sort()) {
    scopeOptions.push({ v: `project:${projectPath}`, label: `项目 · ${projectDisplayName(projectPath)}` });
  }
  const threadSet = new Set<string>();
  for (const p of input.allPlans) {
    const tid = p.atThreadId ?? p.homeThreadId ?? p.from.threadId;
    if (tid && tid !== currentThreadId) threadSet.add(tid);
  }
  for (const tid of [...threadSet].sort()) {
    const title = input.threads.get(tid)?.title?.trim() || tid;
    scopeOptions.push({ v: `thread:${tid}`, label: `对话 · ${title}` });
  }
  if (scope !== 'all' && !scopeOptions.some((o) => o.v === scope)) {
    scopeOptions.push({ v: scope, label: scope });
  }

  const memberFilterOptions: SelectOptionViewModel[] = [
    { v: '', label: '全部成员' },
    ...memberChoices.waitingOptions,
  ];
  if (memberFilter && !memberFilterOptions.some((o) => o.v === memberFilter)) {
    memberFilterOptions.push({ v: memberFilter, label: formatMemberName(memberFilter, input.members, memberFilter) });
  }

  const groupByOptions: SelectOptionViewModel[] = [
    { v: 'status', label: '按状态分组' },
    { v: 'thread', label: '按对话分组' },
    { v: 'project', label: '按项目分组' },
  ];

  const hasFilters = Boolean(q || memberFilter || scope !== 'all');
  const showGraph = viewMode === 'lineage';
  const graph = showGraph
    ? buildLineageGraph({
        allPlans: input.allPlans,
        matchedIds: new Set(matchedPairs.map(({ plan }) => plan.id)),
        highlight: hasFilters,
        threads: input.threads,
        members: input.members,
      })
    : null;

  return {
    tab: input.tab,
    query: input.query,
    groupBy,
    groupByOptions,
    viewMode,
    nextViewMode: showGraph ? 'list' : 'lineage',
    showList: !showGraph,
    showGraph,
    switchViewLabel: showGraph ? '列表视图' : '谱系图',
    memberFilter,
    memberFilterOptions,
    scope,
    scopeOptions,
    hasFilters,
    summaryLine: summaryParts.join(' · '),
    doingSummary,
    tabLater: input.tab === 'later',
    tabDoing: input.tab === 'doing',
    tabClosed: input.tab === 'closed',
    hasAttention: attentionCount > 0,
    counts,
    memberIds: memberChoices.memberIds,
    memberOptions: memberChoices.memberOptions,
    waitingOptions: memberChoices.waitingOptions,
    graph,
    graphCycle: Boolean(graph?.cycle),
    groups,
    items,
  };
}

export function buildBesideViewModel(input: {
  readonly allPlans: readonly Plan[];
  readonly threadId: string | undefined;
  readonly tab?: BesideTab;
  readonly query?: string;
  readonly threads: ReadonlyMap<string, ThreadSummary>;
  readonly threadStatus?: ThreadArchiveLookup;
  readonly members: ReadonlyMap<string, MemberSummary>;
  readonly patrolEntries?: Readonly<Record<string, PatrolEntry>>;
  readonly config?: PlansConfig;
  readonly now?: number;
}): BesideViewModel {
  const tab = input.tab ?? 'later';
  const query = input.query ?? '';
  const now = input.now ?? Date.now();
  const config = input.config ?? DEFAULT_CONFIG;
  const patrolEntries = input.patrolEntries ?? {};
  const memberChoices = buildMemberChoices(input.members);
  const rowContext = {
    planMap: new Map(input.allPlans.map((p) => [p.id, p])),
    threadStatus: input.threadStatus,
    activeCountByMember: countActivePlansByMember(
      input.allPlans,
      input.threads,
      input.members,
      input.threadStatus,
    ),
    patrolEntries,
    memberChoices,
    config,
    now,
  };
  const threadId = input.threadId?.trim() ?? '';
  if (!threadId) {
    return {
      hasThread: false,
      noThread: true,
      tab,
      query,
      threadId: '',
      threadTitle: '',
      laterCount: 0,
      doingCount: 0,
      closedCount: 0,
      attentionCount: 0,
      memberIds: memberChoices.memberIds,
      memberOptions: memberChoices.memberOptions,
      waitingOptions: memberChoices.waitingOptions,
      groups: [],
      items: [],
    };
  }
  const q = query.trim().toLowerCase();
  const linkedPairs = input.allPlans
    .filter((p) => p.homeThreadId === threadId || p.atThreadId === threadId || p.from.threadId === threadId)
    .sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      return b.updatedAt - a.updatedAt;
    })
    .map((plan) => ({ plan, row: toRow(plan, input.threads, input.members, rowContext) }))
    .filter(({ plan, row }) => planMatchesQuery(row, plan, q));

  const laterRows = linkedPairs.filter(({ row }) => row.state === 'later').map(({ row }) => row);
  const doingRows = linkedPairs.filter(({ row }) => row.state === 'doing').map(({ row }) => row);
  const closedRows = linkedPairs.filter(({ row }) => !OPEN_STATES.includes(row.state)).map(({ row }) => row);
  const attentionCount = doingRows.filter(
    (r) => r.doingBucket === 'owner' || r.doingBucket === 'stuck',
  ).length;

  const visible = tab === 'doing' ? doingRows : tab === 'closed' ? closedRows : laterRows;
  const groups = buildGroupsForTab(tab, visible);
  const items = groups.flatMap((g) => g.items);

  return {
    hasThread: true,
    noThread: false,
    tab,
    query,
    threadId,
    threadTitle: input.threads.get(threadId)?.title?.trim() || threadId,
    laterCount: laterRows.length,
    doingCount: doingRows.length,
    closedCount: closedRows.length,
    attentionCount,
    memberIds: memberChoices.memberIds,
    memberOptions: memberChoices.memberOptions,
    waitingOptions: memberChoices.waitingOptions,
    groups,
    items,
  };
}
