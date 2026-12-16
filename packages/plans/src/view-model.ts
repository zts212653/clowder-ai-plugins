import { planRefs } from './dependencies.js';
import type { MemberSummary, ThreadSummary } from './host.js';
import { DEFAULT_CONFIG, OPEN_STATES, type Plan, type PlanState, type PlansConfig, type Step } from './model.js';
import {
  countActivePlansByMember,
  evaluateAutoStartHold,
  isPlanArchived,
  resolveCanonicalMemberId,
  type ThreadArchiveLookup,
} from './service.js';

export type BoardTab = 'open' | 'later' | 'doing' | 'blocked' | 'closed' | 'all';
export type BesideTab = 'open' | 'doing' | 'closed';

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

export interface SelectOptionViewModel {
  readonly v: string;
  readonly label: string;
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
  readonly assigneeLabel: string;
  readonly threadLabel: string;
  readonly tone: '' | 'warn' | 'ok';
  readonly canStart: boolean;
  readonly canDone: boolean;
  readonly canReopen: boolean;
  readonly canSuspend: boolean;
  readonly canResume: boolean;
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

export interface BoardCountsViewModel {
  readonly open: number;
  readonly later: number;
  readonly doing: number;
  readonly done: number;
  readonly dropped: number;
  readonly closed: number;
  readonly all: number;
  readonly blocked: number;
  readonly legacyImported: number;
}

export interface BoardViewModel {
  readonly tab: BoardTab;
  readonly query: string;
  readonly summaryLine: string;
  readonly tabOpen: boolean;
  readonly tabLater: boolean;
  readonly tabDoing: boolean;
  readonly tabBlocked: boolean;
  readonly tabClosed: boolean;
  readonly tabAll: boolean;
  readonly hasBlocked: boolean;
  readonly counts: BoardCountsViewModel;
  readonly memberIds: readonly string[];
  readonly memberOptions: readonly SelectOptionViewModel[];
  readonly waitingOptions: readonly SelectOptionViewModel[];
  readonly items: readonly PlanRowViewModel[];
}

export interface BesideViewModel {
  readonly hasThread: boolean;
  readonly noThread: boolean;
  readonly tab: BesideTab;
  readonly threadId: string;
  readonly threadTitle: string;
  readonly openCount: number;
  readonly doingCount: number;
  readonly closedCount: number;
  readonly blockedCount: number;
  readonly memberIds: readonly string[];
  readonly memberOptions: readonly SelectOptionViewModel[];
  readonly waitingOptions: readonly SelectOptionViewModel[];
  readonly items: readonly PlanRowViewModel[];
}

const STATE_LABELS: Record<PlanState, string> = {
  later: '记着',
  doing: '在做',
  done: '做完',
  dropped: '不做了',
};

const STEP_LABELS: Record<Step['what'], string> = {
  noted: '登记规划',
  started: '开始执行',
  done: '结项完成',
  dropped: '取消放弃',
  reopened: '重新打开',
  retitled: '修改标题',
  moved: '移动归属',
  suspended: '暂时挂起',
  resumed: '恢复推进',
  waiting: '声明卡点',
  continued: '解除卡点',
  reminded: '停滞提醒',
  checked: '验收记录',
  imported: '旧 Backlog 导入',
  sourceCorrected: '订正出处',
};

function formatTime(ts: number): string {
  const date = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

interface MemberChoices {
  readonly memberIds: readonly string[];
  readonly memberOptions: readonly SelectOptionViewModel[];
  readonly waitingOptions: readonly SelectOptionViewModel[];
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
    waitingOptions: [{ v: 'owner', label: '机主 (@owner)' }, ...rosterOptions],
  };
}

function toRow(
  plan: Plan,
  threads: ReadonlyMap<string, ThreadSummary>,
  members: ReadonlyMap<string, MemberSummary>,
  context: {
    readonly planMap: ReadonlyMap<string, Plan>;
    readonly threadStatus?: ThreadArchiveLookup;
    readonly activeCountByMember: ReadonlyMap<string, number>;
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
  const assigneeLabel =
    member?.displayName || member?.nickname || member?.name || (plan.assignee ? `@${plan.assignee}` : '未指派');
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

  let autoStartHoldReason: string | undefined;
  if (plan.state === 'later' && !plan.suspended && plan.dispatch) {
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
  if (isPlanArchived(plan, threads, context.threadStatus)) {
    subParts.push('已静默（关联对话已归档或不可用）');
  } else if (plan.waiting) {
    subParts.push(`卡点：等 @${plan.waiting.on}（${plan.waiting.why}）`);
  } else if (plan.suspended) {
    subParts.push(plan.resumeAt ? `暂挂至 ${plan.resumeAt}` : '已暂挂');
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

  const stateLabel = plan.suspended ? `${STATE_LABELS[plan.state]}·暂挂` : STATE_LABELS[plan.state];
  const unmetAcceptanceCount = (plan.acceptance ?? []).filter((a) => a.state !== 'passed').length;
  const isOpen = OPEN_STATES.includes(plan.state);
  const tone: '' | 'warn' | 'ok' =
    isOpen && (plan.waiting || autoStartHoldReason)
      ? 'warn'
      : plan.state === 'done'
        ? 'ok'
        : '';

  const detailParts: string[] = [
    `编号：${plan.id}`,
    `对话：${threadLabel}`,
    `负责人：${assigneeLabel}`,
    `更新于：${formatTime(plan.updatedAt)}`,
  ];
  if (plan.description) detailParts.push(`说明：${plan.description}`);
  if (plan.dependencies) detailParts.push(`依赖：${plan.dependencies}`);
  if (plan.waiting) detailParts.push(`当前卡点：等 @${plan.waiting.on}（${plan.waiting.why}）`);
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
      sub: `${step.by} · ${formatTime(step.at)}`,
    }));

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
    meta: `${stateLabel} · ${assigneeLabel} · ${formatTime(plan.updatedAt)}`,
    state: plan.state,
    stateLabel,
    assigneeLabel,
    threadLabel,
    tone,
    canStart: plan.state === 'later' && !plan.suspended,
    canDone: isOpen && unmetAcceptanceCount === 0,
    canReopen: !isOpen,
    canSuspend: isOpen && !plan.suspended,
    canResume: isOpen && Boolean(plan.suspended),
    canSetWaiting: isOpen && !plan.waiting,
    canClearWaiting: isOpen && Boolean(plan.waiting),
    canDrop: isOpen,
    isBlocked: Boolean(plan.waiting),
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

export function normalizeBoardTab(raw: string | undefined): BoardTab {
  switch (raw) {
    case 'later':
    case 'doing':
    case 'blocked':
    case 'closed':
    case 'all':
      return raw;
    default:
      return 'open';
  }
}

export function normalizeBesideTab(raw: string | undefined): BesideTab {
  switch (raw) {
    case 'doing':
    case 'closed':
      return raw;
    default:
      return 'open';
  }
}

export function buildBoardViewModel(input: {
  readonly allPlans: readonly Plan[];
  readonly tab: BoardTab;
  readonly query: string;
  readonly threads: ReadonlyMap<string, ThreadSummary>;
  readonly threadStatus?: ThreadArchiveLookup;
  readonly members: ReadonlyMap<string, MemberSummary>;
  readonly config?: PlansConfig;
  readonly now?: number;
}): BoardViewModel {
  const memberChoices = buildMemberChoices(input.members);
  const rowContext = {
    planMap: new Map(input.allPlans.map((p) => [p.id, p])),
    threadStatus: input.threadStatus,
    activeCountByMember: countActivePlansByMember(input.allPlans, input.threads, input.members, input.threadStatus),
    memberChoices,
    config: input.config ?? DEFAULT_CONFIG,
    now: input.now ?? Date.now(),
  };
  const openCount = input.allPlans.filter((p) => OPEN_STATES.includes(p.state)).length;
  const laterCount = input.allPlans.filter((p) => p.state === 'later').length;
  const doingCount = input.allPlans.filter((p) => p.state === 'doing').length;
  const doneCount = input.allPlans.filter((p) => p.state === 'done').length;
  const droppedCount = input.allPlans.filter((p) => p.state === 'dropped').length;
  const blockedCount = input.allPlans.filter((p) => OPEN_STATES.includes(p.state) && Boolean(p.waiting)).length;
  const legacyCount = input.allPlans.filter((p) => p.legacy?.source === 'legacy-backlog').length;

  const counts: BoardCountsViewModel = {
    open: openCount,
    later: laterCount,
    doing: doingCount,
    done: doneCount,
    dropped: droppedCount,
    closed: doneCount + droppedCount,
    all: input.allPlans.length,
    blocked: blockedCount,
    legacyImported: legacyCount,
  };

  const summaryParts = [
    `${openCount} 未了结`,
    `${doingCount} 在做`,
    ...(blockedCount > 0 ? [`${blockedCount} 卡点`] : []),
    `${counts.closed} 已结项`,
    ...(legacyCount > 0 ? [`已导入 ${legacyCount} 条旧 Backlog`] : []),
  ];

  const q = input.query.trim().toLowerCase();
  const filtered = input.allPlans
    .filter((plan) => {
      if (input.tab === 'open' && !OPEN_STATES.includes(plan.state)) return false;
      if (input.tab === 'later' && plan.state !== 'later') return false;
      if (input.tab === 'doing' && plan.state !== 'doing') return false;
      if (input.tab === 'blocked' && !(OPEN_STATES.includes(plan.state) && Boolean(plan.waiting))) return false;
      if (input.tab === 'closed' && OPEN_STATES.includes(plan.state)) return false;
      if (q) {
        const hay = [
          plan.id,
          plan.title,
          plan.description,
          plan.assignee,
          plan.dependencies,
          plan.legacy?.projectId,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    })
    .sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      return b.updatedAt - a.updatedAt;
    });

  return {
    tab: input.tab,
    query: input.query,
    summaryLine: summaryParts.join(' · '),
    tabOpen: input.tab === 'open',
    tabLater: input.tab === 'later',
    tabDoing: input.tab === 'doing',
    tabBlocked: input.tab === 'blocked',
    tabClosed: input.tab === 'closed',
    tabAll: input.tab === 'all',
    hasBlocked: counts.blocked > 0,
    counts,
    memberIds: memberChoices.memberIds,
    memberOptions: memberChoices.memberOptions,
    waitingOptions: memberChoices.waitingOptions,
    items: filtered.map((p) => toRow(p, input.threads, input.members, rowContext)),
  };
}

export function buildBesideViewModel(input: {
  readonly allPlans: readonly Plan[];
  readonly threadId: string | undefined;
  readonly tab?: BesideTab;
  readonly threads: ReadonlyMap<string, ThreadSummary>;
  readonly threadStatus?: ThreadArchiveLookup;
  readonly members: ReadonlyMap<string, MemberSummary>;
  readonly config?: PlansConfig;
  readonly now?: number;
}): BesideViewModel {
  const tab = input.tab ?? 'open';
  const memberChoices = buildMemberChoices(input.members);
  const rowContext = {
    planMap: new Map(input.allPlans.map((p) => [p.id, p])),
    threadStatus: input.threadStatus,
    activeCountByMember: countActivePlansByMember(input.allPlans, input.threads, input.members, input.threadStatus),
    memberChoices,
    config: input.config ?? DEFAULT_CONFIG,
    now: input.now ?? Date.now(),
  };
  const threadId = input.threadId?.trim() ?? '';
  if (!threadId) {
    return {
      hasThread: false,
      noThread: true,
      tab,
      threadId: '',
      threadTitle: '',
      openCount: 0,
      doingCount: 0,
      closedCount: 0,
      blockedCount: 0,
      memberIds: memberChoices.memberIds,
      memberOptions: memberChoices.memberOptions,
      waitingOptions: memberChoices.waitingOptions,
      items: [],
    };
  }
  const linked = input.allPlans.filter(
    (p) => p.homeThreadId === threadId || p.atThreadId === threadId || p.from.threadId === threadId,
  );
  const openPlans = linked.filter((p) => OPEN_STATES.includes(p.state));
  const doingPlans = linked.filter((p) => p.state === 'doing');
  const closedPlans = linked.filter((p) => !OPEN_STATES.includes(p.state));

  const visible = (tab === 'doing' ? doingPlans : tab === 'closed' ? closedPlans : openPlans).sort(
    (a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      return b.updatedAt - a.updatedAt;
    },
  );

  return {
    hasThread: true,
    noThread: false,
    tab,
    threadId,
    threadTitle: input.threads.get(threadId)?.title?.trim() || threadId,
    openCount: openPlans.length,
    doingCount: doingPlans.length,
    closedCount: closedPlans.length,
    blockedCount: openPlans.filter((p) => Boolean(p.waiting)).length,
    memberIds: memberChoices.memberIds,
    memberOptions: memberChoices.memberOptions,
    waitingOptions: memberChoices.waitingOptions,
    items: visible.map((p) => toRow(p, input.threads, input.members, rowContext)),
  };
}
