import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { PluginActionHandler, PluginHostActionContext, PluginOwnerHttpContext } from '@clowder-ai/plugin-sdk';
import { z } from 'zod';
import {
  artifactDecision, artifactDetail, artifactLocator, artifactRegistration, artifactResume, artifacts,
  decideArtifact, registerArtifact, resumeArtifactReview,
} from './artifacts.js';
import { confirmPolicyPlan, enqueueIntake } from './inbox.js';
import { assertGoalStages } from './gates.js';
import { authorizationFor, authorizeAction, completeWake, policySchema, proposalAction, readPolicy, reserveWake, savePolicy, supervisionFor } from './policy.js';
import type { SuperagentHost } from './runtime.js';
import { audit } from './patrol.js';
import {
  type Audit,
  auditSchema,
  type Blocker,
  blockerSchema,
  editIndex,
  editQueue,
  inboxSchema,
  type Proposal,
  proposalSchema,
  type Preferences,
  questionSchema,
  read,
  readPreferences,
  record,
  records,
  type Review,
  reviewSchema,
  runtimeSchema,
  writeRecord,
  workSchema,
} from './state.js';
import { bindTheme, bindThemeSchema, saveTheme, saveThemeSchema, themeBoard } from './themes.js';
import { clearWorkQuestions, findWork, finishWork, recordDelivery, send } from './work.js';

/**
 * The console is the owner-facing side of the same durable facts the patrol
 * derives. It never invents state: every row it returns is read back from
 * storage, so what the owner sees is what the next tick will act on.
 */

const json = (status: number, payload: unknown) => ({
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  body: JSON.stringify(payload ?? null),
});

/** Stable short id for owner-initiated records. */
function shortId(parts: string[]) {
  return createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 16);
}

export interface ConsoleSnapshot {
  status: 'setup' | 'error' | 'paused' | 'listening';
  policyMode: z.infer<typeof policySchema>['mode'];
  detail?: string;
  name: string;
  commander: string | null;
  mainThreadId: string | null;
  /** Rows that need the owner, grouped in the order the action rail shows them. */
  blockers: Blocker[];
  /** Reviews awaiting the owner, each pinned to one artifact revision. */
  reviews: Review[];
  artifactReviews: Awaited<ReturnType<typeof artifacts>>;
  /** Proposals awaiting confirmation; nothing here has executed yet. */
  proposals: Proposal[];
  /** Recent audit rows, newest first, for the timeline at the bottom. */
  timeline: Audit[];
  /** Counts for the rail badges; derived, never stored. */
  counts: { needMe: number; blocked: number; waiting: number; advancing: number };
  checkedAt: number | null;
}

/** How a blocker maps onto the rail group the page renders. */
export function railGroup(blocker: Blocker): 'needMe' | 'blocked' | 'waiting' | 'advancing' {
  switch (blocker.kind) {
    case 'approval':
      return 'needMe';
    case 'window':
      return 'needMe';
    case 'conflict':
      return 'needMe';
    case 'member':
      return 'blocked';
    case 'external':
      return 'waiting';
    default:
      return 'blocked';
  }
}

export async function snapshot(host: SuperagentHost, pref: Preferences): Promise<ConsoleSnapshot> {
  const runtime = (await read(host, 'runtime', runtimeSchema)) ?? {};
  let openBlockers = (await records(host, 'blocker', blockerSchema)).filter(
    (row) => row.status === 'open' && (!row.snoozedUntil || row.snoozedUntil <= Date.now()),
  );
  const { policy } = await readPolicy(host);
  if (Object.values(policy.sessionRules).some((rule) => rule.mode === 'muted')) {
    const origins = new Map((await records(host, 'work', workSchema)).map((work) => [work.taskId, work.sourceThreadId]));
    openBlockers = openBlockers.filter((row) => {
      const source = origins.get(row.workId) ?? row.threadId;
      return !source || supervisionFor(policy, source) !== 'muted';
    });
  }
  const pendingReviews = (await records(host, 'review', reviewSchema)).filter((row) => row.status === 'pending');
  const artifactReviews = (await artifacts(host)).filter((item) => item.reviewStatus === 'pending');
  const proposals = (await records(host, 'proposal', proposalSchema)).filter(
    (row) => row.status === 'pending' || row.status === 'confirmed',
  );
  // Two rows can share a millisecond; the index order is insertion order, so it
  // breaks the tie deterministically (later write = newer) instead of leaving the
  // "newest first" order to the engine's sort stability.
  const timeline = (await records(host, 'audit', auditSchema))
    .map((row, index) => ({ row, index }))
    .sort((a, b) => b.row.at - a.row.at || b.index - a.index)
    .slice(0, 40)
    .map(({ row }) => row);

  // A pending review is itself something only the owner can move, so it joins
  // the "needs me" count even when no patrol blocker points at it yet.
  const counts = { needMe: pendingReviews.length + artifactReviews.length + proposals.length, blocked: 0, waiting: 0, advancing: 0 };
  for (const row of openBlockers) {
    const group = railGroup(row);
    if (group === 'needMe') counts.needMe += 1;
    else if (group === 'blocked') counts.blocked += 1;
    else if (group === 'waiting') counts.waiting += 1;
    else counts.advancing += 1;
  }

  const ready =
    !!pref.coordinatorId && pref.threadIds.length > 0 && pref.workerIds.length > 0 && !!pref.responsibility.trim();
  const status: ConsoleSnapshot['status'] = runtime.error
    ? 'error'
    : !ready
      ? 'setup'
      : pref.enabled
        ? 'listening'
        : 'paused';

  return {
    status,
    policyMode: policy.mode,
    ...(runtime.error ? { detail: runtime.error } : {}),
    name: pref.name,
    commander: pref.coordinatorId ?? null,
    mainThreadId: runtime.mainThreadId ?? null,
    blockers: openBlockers,
    reviews: pendingReviews,
    artifactReviews,
    proposals,
    timeline,
    counts,
    checkedAt: runtime.lastPatrolAt ?? null,
  };
}

/** Everything the page needs to show one blocker's evidence, read live. */
export async function blockerDetail(host: SuperagentHost, id: string) {
  const blocker = await record(host, 'blocker', id, blockerSchema);
  if (!blocker) throw new Error('这条待办已不存在，可能已被自动收口。');
  const messages = blocker.threadId
    ? (await host.threads.readMessages(blocker.threadId, { limit: 30 })).map((message) => ({
        id: message.id,
        at: message.timestamp,
        from: message.sender.kind === 'cat' ? (message.sender.catId ?? '猫') : message.sender.kind,
        text: message.content.slice(0, 4000),
      }))
    : [];
  const thread = blocker.threadId ? await host.threads.get(blocker.threadId) : null;
  const work = blocker.workId && blocker.sourceRef === `task:${blocker.workId}`
    ? (await records(host, 'work', workSchema)).find((row) => row.taskId === blocker.workId)
    : undefined;
  return {
    blocker,
    thread: thread ? { id: thread.id, title: thread.title, link: thread.deepLinkUrl } : null,
    messages,
    verifyRule: blocker.verifyRule,
    autoCloseWhen: blocker.autoCloseWhen,
    verifiedAt: blocker.verifiedAt,
    canReviewWork: Boolean(work?.deliveredMessageId),
  };
}

/** Decide one pending review. A new artifact revision creates a new row. */
export async function decideReview(
  host: SuperagentHost,
  input: { reviewId: string; decision: 'approved' | 'changes_requested' | 'deferred'; note?: string; expectedRevision?: number },
) {
  const key = `review:${input.reviewId}`;
  const stored = await host.storage.get(key);
  if (!stored) throw new Error('这个审阅项已不存在。');
  const review = reviewSchema.parse(stored.value);
  const note = input.note?.trim() || undefined;
  const next: Review = review.status !== 'pending' ? review : {
    ...review,
    status: input.decision,
    decidedAt: Date.now(),
    ...(note ? { note: note.slice(0, 4000) } : {}),
  };
  if (review.status === 'pending') {
    if ((input.expectedRevision !== undefined && input.expectedRevision !== stored.revision) ||
        !(await host.storage.compareAndSet(key, stored.revision, next)).applied) {
      throw new Error('这个审阅项已经变化，请刷新后复核。');
    }
  } else if (review.status !== input.decision || review.note !== note) {
    throw new Error('这个审阅项已经处理，请刷新后核对决定。');
  }
  await editIndex(host, 'review', review.id, false);
  await audit(host, {
    actor: 'owner',
    action: `review_${input.decision}`,
    summary: `审阅《${review.title}》(${review.revision})：${
      input.decision === 'approved' ? '确认' : input.decision === 'changes_requested' ? '退回修订' : '暂缓'
    }${input.note ? `。意见：${input.note.slice(0, 300)}` : ''}`,
    refs: [review.sourceRef, ...(review.threadId ? [review.threadId] : [])],
  }, next.decidedAt);
  return { review: next };
}

/**
 * Record a proposed command. The page shows this exact payload and only then
 * offers the confirm button; the command itself never runs on submission.
 */
export async function propose(
  host: SuperagentHost,
  input: { command: string; kind: Proposal['kind']; summary: string; payload?: Record<string, unknown> },
) {
  const id = randomUUID();
  const row: Proposal = proposalSchema.parse({
    id,
    createdAt: Date.now(),
    command: input.command,
    kind: input.kind,
    summary: input.summary,
    payload: input.payload ?? {},
    status: 'pending',
  });
  await writeRecord(host, 'proposal', id, row);
  await editIndex(host, 'proposal', id, true);
  return { proposal: row };
}

export async function dropProposal(host: SuperagentHost, id: string) {
  const stored = await host.storage.get(`proposal:${id}`);
  if (!stored) throw new Error('这条待确认指令已不存在。');
  const row = proposalSchema.parse(stored.value);
  if (row.status !== 'pending' && row.status !== 'rejected') throw new Error('这条指令已经确认或过期。');
  const proposal = { ...row, status: 'rejected' as const };
  if (row.status === 'pending' && !(await host.storage.compareAndSet(`proposal:${id}`, stored.revision, proposal)).applied) {
    throw new Error('这条指令已变化，请刷新后重试。');
  }
  if (typeof row.payload.policyPlanId === 'string') {
    const eventId = row.payload.policyPlanId;
    const key = `inbox:${eventId}`;
    const entry = await host.storage.get(key);
    if (entry) {
      const event = inboxSchema.parse(entry.value);
      if (event.phase === 'confirming' && !(await host.storage.compareAndSet(key, entry.revision, { ...event, phase: 'done' })).applied) {
        throw new Error('原会话状态已变化，请刷新后重试。');
      }
      if (event.phase === 'confirming' || event.phase === 'done') await editQueue(host, 'inbox', eventId, false);
    }
  }
  await editIndex(host, 'proposal', id, false);
  return { proposal };
}

async function confirmProposal(host: SuperagentHost, pref: Preferences, id: string, owner: PluginOwnerHttpContext, automatic = false) {
  const key = `proposal:${id}`;
  const stored = await host.storage.get(key);
  if (!stored) throw new Error('这条待确认指令已不存在。');
  const row = proposalSchema.parse(stored.value);
  if (row.status === 'applied') return { proposal: row };
  if (row.status !== 'pending' && (row.status !== 'confirmed' || row.confirmedBy !== owner.userId)) {
    throw new Error('这条指令已经取消或过期。');
  }
  const { policy } = await readPolicy(host);
  if (row.kind === 'route_work' && typeof row.payload.policyPlanId === 'string') {
    if (!pref.enabled) throw new Error('请先开始持续跟进。');
    const mainThreadId = (await read(host, 'runtime', runtimeSchema))?.mainThreadId;
    if (typeof row.payload.sourceThreadId !== 'string' || (!pref.threadIds.includes(row.payload.sourceThreadId) && row.payload.sourceThreadId !== mainThreadId)) {
      throw new Error('原会话已经超出当前监听范围。');
    }
    authorizeAction(policy, { action: 'route_work', threadId: row.payload.sourceThreadId, confirmed: !automatic });
    return confirmPolicyPlan(host, id, row.payload.policyPlanId, owner.userId, () => owner.assertCurrent());
  }
  if (row.kind === 'snooze') {
    if (typeof row.payload.blockerId !== 'string') throw new Error('请选择要暂缓的待办。');
    const blocker = await record(host, 'blocker', row.payload.blockerId, blockerSchema);
    authorizeAction(policy, { action: 'snooze', threadId: blocker?.threadId, confirmed: !automatic });
    const duration = z.number().finite().positive().max(1440).catch(60).parse(row.payload.minutes);
    await owner.assertCurrent();
    const confirmedAt = row.appliedAt ?? Date.now();
    const confirmed = { ...row, status: 'confirmed' as const, confirmedBy: owner.userId, appliedAt: confirmedAt };
    if (row.status === 'pending' && !(await host.storage.compareAndSet(key, stored.revision, confirmed)).applied) {
      throw new Error('这条指令已变化，请刷新后重试。');
    }
    await snoozeBlocker(host, row.payload.blockerId, duration, confirmedAt);
    const proposal = { ...confirmed, status: 'applied' as const, result: row.payload.blockerId };
    await writeRecord(host, 'proposal', id, proposal);
    await editIndex(host, 'proposal', id, false);
    return { proposal };
  }
  if (!pref.enabled || !pref.coordinatorId) throw new Error('请先完成配置并开始持续跟进。');
  const workId = typeof row.payload.workId === 'string' ? row.payload.workId : undefined;
  let prTarget: { threadId: string; workerId: string } | undefined;
  if (typeof row.payload.blockerId === 'string') {
    const blocker = await record(host, 'blocker', row.payload.blockerId, blockerSchema);
    const expectedAction = row.kind === 'nudge' ? 'nudge' : row.kind === 'wake_member' ? 'request_window' : undefined;
    if (!blocker || blocker.status !== 'open' || blocker.dismissedAt !== undefined ||
        blocker.actionKind !== expectedAction || blocker.workId !== workId) {
      throw new Error('这条待办已变化，请刷新后再操作。');
    }
    if (blocker.sourceRef.startsWith('pr:')) {
      const pr = await host.tasks.get({ id: blocker.sourceRef.slice(3) });
      if (pr?.kind !== 'pr_tracking' || pr.userId !== owner.userId || pr.status !== 'blocked')
        throw new Error('这条 PR 已经不再等待审核。');
      if (!workId) {
        if (pr.threadId !== blocker.threadId || !pref.threadIds.includes(pr.threadId) ||
            !pr.ownerCatId || !pref.workerIds.includes(pr.ownerCatId))
          throw new Error('这条 PR 没有已授权的催办对象。');
        prTarget = { threadId: pr.threadId, workerId: pr.ownerCatId };
      }
    }
  }
  const worker = workId && (row.kind === 'nudge' || row.kind === 'wake_member')
    ? await findWork(host, workId)
    : undefined;
  if (worker && (
    worker.task.userId !== owner.userId ||
    worker.task.entrustedWork?.closure.state !== 'open' ||
    worker.task.status === 'done' ||
    !pref.workerIds.includes(worker.work.workerId)
  )) throw new Error('这项工作已收口或超出已授权的执行范围。');
  const destination = worker?.work ?? prTarget;
  if (!destination && (row.kind === 'nudge' || row.kind === 'wake_member')) throw new Error('没有已授权的执行成员可以接收此动作。');
  const threadId = destination?.threadId ?? (await read(host, 'runtime', runtimeSchema))?.mainThreadId;
  if (!threadId) throw new Error('值守会话还未准备好。');
  const policyScope = { action: proposalAction(row.kind), threadId: worker?.work.sourceThreadId ?? prTarget?.threadId, confirmed: !automatic };
  authorizeAction(policy, policyScope);
  await owner.assertCurrent();
  const confirmed = { ...row, status: 'confirmed' as const, confirmedBy: owner.userId };
  if (row.status === 'pending' && !(await host.storage.compareAndSet(key, stored.revision, confirmed)).applied) {
    throw new Error('这条指令已变化，请刷新后重试。');
  }
  if (destination) {
    const wake = await reserveWake(host, policy, { id: `console:${id}`, card: workId ?? String(row.payload.blockerId ?? id), automatic });
    if (!wake.allowed) throw new Error('该事项仍在唤醒冷静期，请稍后重试。');
  }
  authorizeAction((await readPolicy(host)).policy, policyScope);
  await owner.assertCurrent();
  const text = automatic && row.kind === 'nudge'
    ? `指挥台按主理人策略催办。请回报当前状态、阻塞和下一步。本轮授权限于状态回报。来源：${workId ?? row.payload.blockerId}`
    : `主理人 · 经指挥台（${automatic ? '策略授权' : '已确认'}）：${row.command}`;
  const sent = await send(host, threadId, `console:${id}`, text, destination?.workerId);
  if (destination) await completeWake(host, `console:${id}`, sent.messageId);
  if (!destination) {
    await enqueueIntake(host, {
      kind: 'message',
      reason: 'subscription',
      deliveryId: `console:${id}`,
      threadId,
      envelope: {
        messageId: sent.messageId,
        revision: 1,
        threadId,
        actor: { kind: 'plugin', id: host.pluginInstanceId },
        audience: { kind: 'public' },
        occurredAt: new Date(row.createdAt).toISOString(),
        payload: {
          provenance: { origin: { kind: 'plugin', instanceId: host.pluginInstanceId }, epistemicStatus: 'observation' },
          elements: [{ elementId: 'content', kind: 'text', payload: { text: row.command } }],
        },
      },
    }, {
      confirmedBy: owner.userId,
      consoleIntent: row.kind === 'route_work' ? 'route_work' : 'reply',
    });
  }
  const proposal = { ...confirmed, status: 'applied' as const, appliedAt: Date.now(), result: sent.messageId };
  await audit(host, {
    actor: 'owner',
    action: 'proposal_applied',
    summary: destination ? `已转达给执行成员：${row.command.slice(0, 350)}` : `已转达至值守会话：${row.command.slice(0, 350)}`,
    refs: [`message:${sent.messageId}`, threadId],
  }, row.createdAt);
  await writeRecord(host, 'proposal', id, proposal);
  await editIndex(host, 'proposal', id, false);
  return { proposal };
}

/** Close a blocker the owner judges obsolete, with the reason kept for audit. */
export async function dismissBlocker(host: SuperagentHost, id: string, reason: string) {
  const row = await record(host, 'blocker', id, blockerSchema);
  if (!row) throw new Error('这条待办已不存在。');
  if (row.dismissedAt !== undefined) return { blocker: row };
  const next: Blocker = { ...row, status: 'resolved', dismissedAt: Date.now() };
  await writeRecord(host, 'blocker', id, next);
  await audit(host, {
    actor: 'owner',
    action: 'blocker_dismissed',
    summary: `关闭待办《${row.title}》：${reason.slice(0, 300)}`,
    refs: [row.sourceRef],
  });
  return { blocker: next };
}

/** Snooze keeps the row verified but out of the rail until the deadline. */
export async function snoozeBlocker(host: SuperagentHost, id: string, minutes: number, at = Date.now()) {
  const row = await record(host, 'blocker', id, blockerSchema);
  if (!row) throw new Error('这条待办已不存在。');
  const until = at + Math.max(5, Math.min(24 * 60, minutes)) * 60000;
  const next: Blocker = { ...row, snoozedUntil: until };
  await writeRecord(host, 'blocker', id, next);
  await audit(host, {
    actor: 'owner',
    action: 'blocker_snoozed',
    summary: `暂缓待办《${row.title}》到 ${new Date(until).toLocaleString('zh-CN')}。`,
    refs: [row.sourceRef],
  });
  return { blocker: next };
}

/** Register an artifact the owner wants to review at its current revision. */
export async function requestReview(
  host: SuperagentHost,
  input: {
    title: string;
    artifactKind: Review['artifactKind'];
    revision: string;
    sourceRef: string;
    threadId?: string;
    workId?: string;
  },
) {
  const id = shortId([input.sourceRef, input.revision]);
  const existing = await record(host, 'review', id, reviewSchema);
  if (existing) return { review: existing };
  const row: Review = reviewSchema.parse({
    id,
    title: input.title,
    artifactKind: input.artifactKind,
    revision: input.revision,
    sourceRef: input.sourceRef,
    ...(input.threadId ? { threadId: input.threadId } : {}),
    ...(input.workId ? { workId: input.workId } : {}),
    status: 'pending',
    createdAt: Date.now(),
  });
  const previous = (await records(host, 'review', reviewSchema))
    .filter((item) => item.sourceRef === row.sourceRef && item.status === 'pending');
  for (const item of previous) {
    await writeRecord(host, 'review', item.id, { ...item, status: 'superseded', decidedAt: row.createdAt });
    await editIndex(host, 'review', item.id, false);
  }
  await writeRecord(host, 'review', id, row);
  await editIndex(host, 'review', id, true);
  await audit(host, {
    actor: 'owner',
    action: 'review_requested',
    summary: `登记审阅《${row.title}》版本 ${row.revision}。`,
    refs: [row.sourceRef],
  });
  return { review: row };
}

/**
 * The full board: every work the plugin knows about, with its live task state.
 * This is the "全量看板" route behind the rail, kept read-only on purpose.
 */
export async function board(host: SuperagentHost, pref: Preferences) {
  const works = await records(host, 'work', workSchema);
  const prefix = `superagent:${host.pluginInstanceId}:`;
  const tasks = (await host.tasks.list({ kind: 'work' })).filter((task) => task.subjectKey?.startsWith(prefix));
  const links = new Map(works.map((work) => [work.key, work]));
  await Promise.all(tasks.map(async (task) => {
    const key = task.subjectKey!.slice(prefix.length);
    if (!links.has(key)) {
      const work = await record(host, 'work', key, workSchema);
      if (work?.taskId === task.id) links.set(key, work);
    }
  }));
  const taskById = new Map(tasks.map((task) => [task.id, task]));
  const rows = await Promise.all(
    [...links.values()].map(async (work) => {
      const task = work.taskId ? taskById.get(work.taskId) : undefined;
      const thread = await host.threads.get(work.threadId);
      return {
        workId: work.taskId ?? work.key,
        key: work.key,
        title: work.title,
        outcome: work.outcome,
        workerId: work.workerId,
        status: task?.status ?? 'unknown',
        closure: task?.entrustedWork?.closure.state ?? 'unknown',
        threadId: work.threadId,
        threadTitle: thread?.title ?? work.title,
        link: thread?.deepLinkUrl ?? null,
        sourceThreadId: work.sourceThreadId,
      };
    }),
  );
  return { works: rows, workers: pref.workerIds, commander: pref.coordinatorId ?? null };
}

async function scopedThread(host: SuperagentHost, pref: Preferences, threadId: string) {
  const runtime = await read(host, 'runtime', runtimeSchema);
  if (!pref.threadIds.includes(threadId) && runtime?.mainThreadId !== threadId) {
    const { works } = await board(host, pref);
    if (!works.some((work) => work.threadId === threadId || work.sourceThreadId === threadId)) {
      throw new Error('该会话不在当前指挥台的范围内。');
    }
  }
  const thread = await host.threads.get(threadId);
  if (!thread) throw new Error('原会话当前不可用。');
  return thread;
}

async function fullBoard(host: SuperagentHost, pref: Preferences) {
  const [work, current, attached] = await Promise.all([board(host, pref), snapshot(host, pref), artifacts(host)]);
  const themes = await themeBoard(host, pref, {
    reviews: current.reviews,
    blockers: current.blockers,
    artifacts: attached.map((item) => ({ ...item, revision: item.version, artifactKind: item.reviewKind,
      statusKind: item.reviewStatus === 'pending' ? 'review' : item.reviewStatus === 'deferred' ? 'waiting' : item.reviewStatus })),
  });
  return { ...work, ...themes, artifacts: attached };
}

const handoffSchema = z.object({
  id: z.string(), workId: z.string(), oldCatId: z.string(), nextCatId: z.string(),
  originalThreadId: z.string(), ownerId: z.string(), requestedAt: z.number(),
  status: z.literal('awaiting_host'), note: z.string().optional(), executionId: z.string().optional(),
});

async function handoffDetail(host: SuperagentHost, pref: Preferences, workId: string, owner: PluginOwnerHttpContext) {
  const { work, task } = await findWork(host, workId);
  if (task.userId !== owner.userId) throw new Error('只能为当前主理人的工作登记移交。');
  const [cats, messages, requests] = await Promise.all([
    host.threads.getCats(work.threadId), host.threads.readMessages(work.threadId, { limit: 30 }),
    read(host, `handoff:${workId}`, z.array(handoffSchema)),
  ]);
  const candidates = [...cats.routableNow, ...cats.routableNotJoined].filter((cat) =>
    cat.catId !== work.workerId && pref.workerIds.includes(cat.catId));
  const lastExecution = messages.find((message) => message.sender.catId === work.workerId && message.response)?.response;
  return { work, candidates: task.entrustedWork?.closure.state === 'open' ? candidates : [], lastExecution, requests: requests ?? [] };
}

async function requestHandoff(host: SuperagentHost, pref: Preferences, input: { workId: string; nextCatId: string; note?: string }, owner: PluginOwnerHttpContext) {
  const detail = await handoffDetail(host, pref, input.workId, owner);
  if (!detail.candidates.some((cat) => cat.catId === input.nextCatId)) throw new Error('接手成员不可用或已超出授权范围。');
  authorizeAction((await readPolicy(host)).policy, { action: 'failover_owner_cat', threadId: detail.work.sourceThreadId, confirmed: true });
  const key = `handoff:${input.workId}`;
  const id = shortId([input.workId, detail.work.workerId, input.nextCatId, detail.lastExecution?.executionId ?? 'pending']);
  const stored = await host.storage.get(key);
  const requests = z.array(handoffSchema).parse(stored?.value ?? []);
  const existing = requests.find((row) => row.id === id);
  if (existing) return { request: existing };
  await owner.assertCurrent();
  const request = handoffSchema.parse({
    id, workId: input.workId, oldCatId: detail.work.workerId, nextCatId: input.nextCatId,
    originalThreadId: detail.work.threadId, ownerId: owner.userId, requestedAt: Date.now(),
    status: 'awaiting_host', note: input.note, executionId: detail.lastExecution?.executionId,
  });
  if (!(await host.storage.compareAndSet(key, stored?.revision ?? null, [...requests, request])).applied) {
    throw new Error('移交申请已变化，请刷新后核对。');
  }
  await audit(host, { actor: 'owner', action: 'handoff_requested', summary: `已登记《${detail.work.title}》的移交申请，等待 Host 核对旧执行和工位。`,
    refs: [request.id, request.workId, request.originalThreadId, request.nextCatId] }, request.requestedAt);
  return { request };
}

/**
 * Accept (or refuse) a delivered result. Acceptance is the only human act that
 * closes canonical Work, so it is routed through the same owner-operation guard.
 */
async function acceptWork(
  host: SuperagentHost,
  owner: PluginOwnerHttpContext,
  workId: string,
  accepted: boolean,
  note?: string,
) {
  const { work, task } = await findWork(host, workId);
  if (task.userId !== owner.userId || task.status !== 'blocked' || task.entrustedWork?.closure.state !== 'open' || !work.deliveredMessageId) {
    throw new Error('这项工作当前不在待验收状态。');
  }
  if (accepted && (await artifacts(host)).some((item) => item.workId === workId && item.reviewKind && item.reviewStatus !== 'approved')) {
    throw new Error('先完成此工作的当前作品审阅，再验收工作。');
  }
  await owner.assertCurrent();
  const evidence = owner.requestIdentity?.requestId ?? `work-review:${workId}:${task.entrustedWork.revision}`;
  if (!accepted) {
    const pref = await readPreferences(host);
    if (!pref.enabled || !pref.workerIds.includes(work.workerId))
      throw new Error('当前暂停派发，或原执行成员已不在授权范围内。');
    await owner.assertCurrent();
    const message = await send(host, work.threadId, `return:${workId}:${task.entrustedWork.revision}`,
      `主理人退回《${task.title}》的交付结果，请沿原工作继续。${note ? `\n${note}` : ''}`, work.workerId);
    await host.tasks.update(task.id, {
      status: 'doing',
      entrustedWork: {
        expectedRevision: task.entrustedWork.revision,
        progress: { summary: note ?? '退回修订', nextStep: '沿原工作继续', sourceRef: `message:${message.messageId}` },
      },
    });
    await clearWorkQuestions(host, work);
    await recordDelivery(host, work);
    await audit(host, {
      actor: 'owner',
      action: 'work_returned',
      summary: `退回《${task.title}》的交付结果${note ? `：${note.slice(0, 300)}` : ''}。`,
      refs: [workId],
    });
    return { accepted: false };
  }
  await finishWork(host, { work, task }, `owner-request:${evidence}`);
  await audit(host, {
    actor: 'owner',
    action: 'work_accepted',
    summary: `验收通过《${task.title}》${note ? `：${note.slice(0, 300)}` : ''}。`,
    refs: [workId],
  });
  return { accepted: true };
}

/** Question ledger the rail can show as part of "needs me". */
export async function openQuestions(host: SuperagentHost) {
  return (await records(host, 'question', questionSchema)).filter((row) => !row.resolved);
}

function ownerGuard(
  context: PluginHostActionContext | undefined,
  host: SuperagentHost,
  operation: 'read' | 'write',
) {
  if (context?.kind !== 'owner-http-request' || context.pluginInstanceId !== host.pluginInstanceId || context.operation !== operation)
    throw new Error('请通过插件页面打开此控制台');
  return context;
}

const id = z.string().trim().min(1).max(500);
const requestSchema = z.object({ request: z.object({ method: z.string(), body: z.unknown().optional() }) });
const consoleOperation = z.discriminatedUnion('op', [
  z.object({ op: z.literal('snapshot') }),
  z.object({ op: z.literal('board') }),
  z.object({ op: z.literal('get_policy') }),
  z.object({ op: z.literal('set_policy'), policy: policySchema, expectedRevision: z.number().int().nonnegative().nullable() }),
  z.object({ op: z.literal('thread_detail'), threadId: id }),
  z.object({ op: z.literal('handoff_detail'), workId: id }),
  z.object({ op: z.literal('request_handoff'), workId: id, nextCatId: id, note: z.string().trim().max(4000).optional() }),
  bindThemeSchema.options[0].extend({ op: z.literal('bind_theme') }),
  bindThemeSchema.options[1].extend({ op: z.literal('restore_theme') }),
  saveThemeSchema.extend({ op: z.literal('save_theme') }),
  artifactRegistration.extend({ op: z.literal('register_artifact') }),
  artifactLocator.extend({ op: z.literal('artifact_detail') }),
  artifactDecision.extend({ op: z.literal('decide_artifact') }),
  artifactResume.extend({ op: z.literal('resume_artifact_review') }),
  z.object({ op: z.literal('questions') }),
  z.object({ op: z.literal('blocker_detail'), id }),
  z.object({ op: z.literal('confirm_proposal'), id }),
  z.object({ op: z.literal('drop_proposal'), id }),
  z.object({ op: z.literal('snooze_blocker'), id, minutes: z.number().finite().positive().default(60) }),
  z.object({ op: z.literal('dismiss_blocker'), id, reason: z.string().max(4000).default('主理人手动关闭') }),
  z.object({
    op: z.literal('decide_review'),
    reviewId: id,
    expectedRevision: z.number().int().nonnegative().optional(),
    decision: z.enum(['approved', 'changes_requested', 'deferred']),
    note: z.string().max(4000).optional(),
  }),
  z.object({
    op: z.literal('propose'),
    command: proposalSchema.shape.command,
    kind: proposalSchema.shape.kind,
    summary: proposalSchema.shape.summary,
    payload: proposalSchema.shape.payload,
  }),
  z.object({
    op: z.literal('request_review'),
    title: reviewSchema.shape.title,
    artifactKind: reviewSchema.shape.artifactKind,
    revision: reviewSchema.shape.revision,
    sourceRef: reviewSchema.shape.sourceRef,
    threadId: id.optional(),
    workId: id.optional(),
  }),
  z.object({ op: z.literal('accept_work'), workId: id, accepted: z.boolean(), note: z.string().max(4000).optional() }),
]);

/**
 * HTTP surface backing the frame. GET returns the page; every POST re-checks
 * the owner context the Host attached before it touches durable state.
 */
export function createConsole(
  host: SuperagentHost,
  preferences: () => Promise<Preferences>,
  current: () => void,
): Record<string, PluginActionHandler> {
  const state = async () => snapshot(host, await preferences());

  return {
    async 'superagent.page'(input: unknown, _native?: unknown, context?: PluginHostActionContext) {
      current();
      const parsed = requestSchema.safeParse(input);
      if (!parsed.success) return json(400, { error: '无效的控制台请求。' });
      const request = parsed.data.request;
      if (request.method !== 'GET' && request.method !== 'POST')
        return json(405, { error: '此入口只接受读取或页面操作。' });
      const owner = ownerGuard(context, host, request.method === 'GET' ? 'read' : 'write');
      await owner.assertCurrent();
      if (request.method === 'GET') {
        return {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
          body: await readFile(new URL('./page.html', import.meta.url), 'utf8'),
        };
      }
      const operation = consoleOperation.safeParse(request.body);
      if (!operation.success) return json(400, { error: '未知的页面操作或参数无效。' });
      const body = operation.data;
      try {
        switch (body.op) {
          case 'snapshot': {
            const snap = await state();
            const thread = snap.mainThreadId ? await host.threads.get(snap.mainThreadId) : null;
            const messages = thread ? await host.threads.readMessages(thread.id, { limit: 40 }) : [];
            return json(200, {
              ...snap,
              mainThreadLink: thread?.deepLinkUrl ?? null,
              messages: await Promise.all(messages.filter((message) => message.content.trim()).map(async (message) => {
                const { catId, kind: sender } = message.sender;
                const actor = sender === 'owner' ? (await host.messaging.get(message.id))?.from?.kind : undefined;
                const from = sender === 'cat' ? (catId === snap.commander ? snap.name : catId ?? '成员')
                  : actor === 'user' ? '你'
                    : actor === 'plugin' ? 'Superagent'
                      : '会话消息';
                const kind = sender === 'cat' ? 'commander' : actor === 'user' ? 'owner' : 'system';
                return { id: message.id, at: message.timestamp, from, kind, text: message.content.slice(0, 4000) };
              })),
            });
          }
          case 'blocker_detail':
            return json(200, await blockerDetail(host, body.id));
          case 'get_policy': {
            const [config, pref] = await Promise.all([readPolicy(host), preferences()]);
            return json(200, { ...config, scope: pref });
          }
          case 'set_policy': {
            const pref = await preferences();
            if (Object.keys(body.policy.sessionRules).some((id) => !pref.threadIds.includes(id))) {
              throw new Error('会话规则必须属于已配置的监听范围。');
            }
            return json(200, { ...await savePolicy(host, body, () => owner.assertCurrent()), scope: pref });
          }
          case 'thread_detail': {
            const thread = await scopedThread(host, await preferences(), body.threadId);
            const messages = (await host.threads.readMessages(thread.id, { limit: 30 })).map((message) => ({
              id: message.id, at: message.timestamp, from: message.sender.catId ?? message.sender.kind,
              text: message.content.slice(0, 4000),
            }));
            return json(200, { thread: { id: thread.id, title: thread.title, link: thread.deepLinkUrl }, messages });
          }
          case 'handoff_detail':
            return json(200, await handoffDetail(host, await preferences(), body.workId, owner));
          case 'request_handoff':
            return json(200, await requestHandoff(host, await preferences(), body, owner));
          case 'bind_theme':
          case 'restore_theme': {
            const { op: _op, ...binding } = body;
            return json(200, await bindTheme(host, await preferences(), binding, () => owner.assertCurrent()));
          }
          case 'save_theme': {
            const { op: _op, ...theme } = body;
            if (theme.goal) await assertGoalStages(host, theme.themeId ?? '', theme.goal);
            return json(200, await saveTheme(host, await preferences(), theme, () => owner.assertCurrent()));
          }
          case 'register_artifact': {
            const { op: _op, ...item } = body;
            const pref = await preferences();
            if (item.threadId) await scopedThread(host, pref, item.threadId);
            if (item.workId) {
              const { task } = await findWork(host, item.workId);
              if (task.userId !== owner.userId) throw new Error('作品须绑定当前主理人的工作。');
            }
            if (item.sourceRef.startsWith('message:')) {
              const source = await host.messaging.get(item.sourceRef.slice(8));
              if (!source || source.threadId !== item.threadId) throw new Error('作品须绑定可读取的原会话消息。');
            }
            if (item.themeId) {
              const theme = (await themeBoard(host, pref)).themes.find((entry) => entry.id === item.themeId);
              if (!theme || (item.threadId && !theme.threadIds.includes(item.threadId))) throw new Error('请选择与会话相符的主题。');
              const stage = theme.goal?.stages.find((entry) => entry.id === item.stageId);
              if (item.stageId && !stage) throw new Error('主题中没有该阶段。');
              if (item.checkId && !stage?.checks?.some((entry) => entry.id === item.checkId)) throw new Error('阶段中没有该检查项。');
            } else if (item.stageId || item.checkId) throw new Error('阶段检查必须关联主题。');
            return json(200, await registerArtifact(host, item, () => owner.assertCurrent()));
          }
          case 'artifact_detail':
            return json(200, await artifactDetail(host, body));
          case 'decide_artifact':
            return json(200, await decideArtifact(host, body, owner.userId, () => owner.assertCurrent()));
          case 'resume_artifact_review':
            return json(200, await resumeArtifactReview(host, body, () => owner.assertCurrent()));
          case 'decide_review':
            return json(200, await decideReview(host, body));
          case 'propose': {
            const { policy } = await readPolicy(host);
            const blocker = typeof body.payload.blockerId === 'string'
              ? await record(host, 'blocker', body.payload.blockerId, blockerSchema) : undefined;
            const workId = typeof body.payload.workId === 'string' ? body.payload.workId : blocker?.workId;
            const work = workId ? (await findWork(host, workId)).work : undefined;
            const mode = authorizationFor(policy, proposalAction(body.kind), work?.sourceThreadId ?? blocker?.threadId);
            if (mode === 'deny') throw new Error('当前策略禁止此动作。');
            const proposed = await propose(host, body);
            if (mode === 'auto') return json(200, await confirmProposal(host, await preferences(), proposed.proposal.id, owner, true));
            return json(200, proposed);
          }
          case 'confirm_proposal':
            return json(200, await confirmProposal(host, await preferences(), body.id, owner));
          case 'drop_proposal':
            return json(200, await dropProposal(host, body.id));
          case 'dismiss_blocker':
            return json(200, await dismissBlocker(host, body.id, body.reason));
          case 'snooze_blocker':
            authorizeAction((await readPolicy(host)).policy, { action: 'snooze', confirmed: true });
            return json(200, await snoozeBlocker(host, body.id, body.minutes));
          case 'request_review':
            return json(200, await requestReview(host, body));
          case 'board':
            return json(200, await fullBoard(host, await preferences()));
          case 'accept_work':
            return json(200, await acceptWork(host, owner, body.workId, body.accepted, body.note));
          case 'questions':
            return json(200, { questions: await openQuestions(host) });
        }
      } catch (error) {
        return json(409, { error: error instanceof Error ? error.message : '操作未完成，请重试。' });
      }
    },
    async 'superagent.activity'(_input: unknown, _native?: unknown, context?: PluginHostActionContext) {
      current();
      const owner = ownerGuard(context, host, 'read');
      await owner.assertCurrent();
      // The rail's live badge reads only the derived counts; it is cheap enough
      // to poll without touching every thread.
      const s = await state();
      return json(200, {
        counts: s.counts,
        status: s.status,
        checkedAt: s.checkedAt,
        activity: s.counts.needMe ? { kind: 'unread', label: `${s.counts.needMe} 项待处理` } : null,
      });
    },
  };
}
