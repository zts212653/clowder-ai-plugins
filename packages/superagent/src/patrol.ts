import { createHash } from 'node:crypto';
import { authorizationFor, readPolicy, supervisionFor, supervisionThreshold, type WatchdogPolicy } from './policy.js';
import type { SuperagentHost } from './runtime.js';
import {
  type Audit,
  auditSchema,
  type Blocker,
  blockerSchema,
  editIndex,
  type Preferences,
  questionSchema,
  read,
  record,
  records,
  runtimeSchema,
  type WorkLink,
  writeRecord,
  workSchema,
} from './state.js';

/**
 * The patrol is the zero-LLM layer: it re-derives every blocker from the source
 * on each pass, so a fact that stopped being true disappears on its own. Nothing
 * here calls a model; waking the commander is a separate decision.
 */

const AUDIT_INDEX_LIMIT = 500;
const WINDOW_HINT = /本地|runtime|实机|窗口/i;

export interface PatrolResult {
  created: Blocker[];
  resolved: Blocker[];
  open: Blocker[];
  /** Work threads whose sources could not be re-read this pass. */
  unverified: string[];
  checkedAt: number;
}

function blockerId(kind: string, sourceRef: string) {
  return createHash('sha256').update(`${kind}|${sourceRef}`).digest('hex').slice(0, 16);
}

/**
 * Compare two blocker snapshots by value, not by key order. Rows are written
 * through a schema, so a re-derived row and its stored copy can carry the same
 * content in a different key order; JSON.stringify would call that a change and
 * re-announce an unchanged row on every pass.
 */
function sameBlocker(a: Blocker, b: Blocker) {
  const keys = [
    'id',
    'kind',
    'title',
    'detail',
    'actionLabel',
    'actionKind',
    'workId',
    'threadId',
    'sourceRef',
    'verifyRule',
    'autoCloseWhen',
    'firstSeenAt',
    'status',
    'snoozedUntil',
  ] as const;
  return keys.every((key) => a[key] === b[key]);
}

function candidate(input: Omit<Blocker, 'id' | 'verifiedAt' | 'firstSeenAt' | 'status' | 'snoozedUntil'>) {
  return { ...input, id: blockerId(input.kind, input.sourceRef) };
}

function lastWorkerMessage(
  messages: readonly { timestamp?: number; content: string; sender: { kind: string; catId?: string } }[],
  workerId: string,
) {
  return messages
    .filter((message) => message.sender.kind === 'cat' && message.sender.catId === workerId && message.content.trim())
    .sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0))[0];
}

export async function patrol(
  host: SuperagentHost, pref: Preferences, now = Date.now(), savedPolicy?: WatchdogPolicy,
): Promise<PatrolResult> {
  const policy = savedPolicy ?? (await readPolicy(host)).policy;
  const indexed = await records(host, 'blocker', blockerSchema);
  const previous = new Map(
    indexed.filter((row) => row.status === 'open' || row.dismissedAt !== undefined).map((row) => [row.id, row]),
  );
  const works = await records(host, 'work', workSchema);
  const questions = await records(host, 'question', questionSchema);
  const found = new Map<string, Blocker>();
  const unverified = new Set<string>();
  const unverifiedWorks = new Set<string>();
  const unverifiedPrThreads = new Set<string>();
  const uncertainPrLinks = new Set<string>();
  const prScopes = new Map<string, WorkLink[]>(
    pref.threadIds.filter((id) => supervisionFor(policy, id) !== 'muted').map((id) => [id, []]),
  );

  const derive = (value: ReturnType<typeof candidate>) => {
    const before = previous.get(value.id);
    found.set(value.id, {
      ...value,
      verifiedAt: now,
      firstSeenAt: before?.firstSeenAt ?? now,
      status: before?.dismissedAt === undefined ? 'open' : before.status,
      ...(before?.snoozedUntil ? { snoozedUntil: before.snoozedUntil } : {}),
      ...(before?.dismissedAt === undefined ? {} : { dismissedAt: before.dismissedAt }),
    });
  };

  const deriveQuestion = (question: (typeof questions)[number], work?: WorkLink) => {
    if (supervisionFor(policy, question.sourceThreadId) === 'muted') return;
    derive(
      candidate({
        kind: 'approval',
        title: work ? `${work.title}：等你回答一个问题` : '有一条委托待你补充说明',
        detail: question.content.slice(0, 2000),
        actionLabel: '去回答',
        actionKind: 'open_review',
        ...(work?.taskId ? { workId: work.taskId } : {}),
        threadId: question.sourceThreadId,
        sourceRef: `question:${question.id}`,
        verifyRule: work ? '重读该问题是否仍未解决，且所属工作仍未收口' : '重读委托的澄清问题是否仍未回答',
        autoCloseWhen: work ? '你作答后问题标记为已解决，或该工作已收口' : '你的回答被接收，或原会话不再跟进',
      }),
    );
  };

  const intakeQuestions = questions.filter(
    (question) => !question.workId && !question.resolved && question.kind !== 'result',
  );
  if (intakeQuestions.length) {
    const mainThreadId = (await read(host, 'runtime', runtimeSchema))?.mainThreadId;
    intakeQuestions
      .filter((question) => question.sourceThreadId === mainThreadId || pref.threadIds.includes(question.sourceThreadId))
      .forEach((question) => deriveQuestion(question));
  }

  for (const work of works) {
    if (!work.taskId || supervisionFor(policy, work.sourceThreadId) === 'muted') continue;
    const relatedThreads = new Set([work.threadId, work.sourceThreadId]);
    let workRead = false;
    try {
      const task = await host.tasks.get({ id: work.taskId });
      workRead = true;
      if (!task) continue;
      const closure = task.entrustedWork?.closure.state;
      if ((closure && closure !== 'open') || task.status === 'done') continue;

      relatedThreads.forEach((threadId) => {
        if (supervisionFor(policy, threadId) === 'muted') return;
        const scope = prScopes.get(threadId);
        if (scope) scope.push(work);
        else prScopes.set(threadId, [work]);
      });

      for (const question of questions) {
        if (question.resolved || question.kind === 'result' || question.workId !== work.taskId) continue;
        deriveQuestion(question, work);
      }

      if (task.status === 'blocked') {
        const messages = await host.threads.readMessages(work.threadId, { limit: 20 });
        const latest = lastWorkerMessage(messages, work.workerId);
        const content = latest?.content ?? '';
        const needsWindow = WINDOW_HINT.test(content);
        derive(
          candidate({
            kind: needsWindow ? 'window' : 'approval',
            title: needsWindow ? `${work.title}：需要你在本地开窗验收` : `${work.title}：等你拍板`,
            detail: content.slice(0, 2000) || '执行成员已交回结果，等待你的决定。',
            actionLabel: needsWindow ? '安排开窗' : '去看结果',
            actionKind: needsWindow ? 'request_window' : 'open_review',
            workId: work.taskId,
            threadId: work.threadId,
            sourceRef: `task:${work.taskId}`,
            verifyRule: '重读该工作线程最近消息与任务状态，确认仍在等待你',
            autoCloseWhen: '你确认或退回后该工作重新开始执行，或已收口',
          }),
        );
      } else if (task.status === 'doing') {
        const stallMinutes = supervisionThreshold(policy, work.sourceThreadId);
        const messages = await host.threads.readMessages(work.threadId, { limit: 5 });
        const latest = lastWorkerMessage(messages, work.workerId);
        const idleSince = latest?.timestamp ?? task.updatedAt;
        const cats = await host.threads.getCats(work.threadId);
        const workerRoutable =
          cats.routableNow.some((cat) => cat.catId === work.workerId) ||
          cats.routableNotJoined.some((cat) => cat.catId === work.workerId);
        if (!workerRoutable) {
          derive(
            candidate({
              kind: 'member',
              title: `${work.title}：执行成员当前不可派发`,
              detail: `${work.workerId} 未出现在该线程可路由成员中，工作会停在这里。`,
              actionLabel: '换人接手',
              actionKind: 'rebind',
              workId: work.taskId,
              threadId: work.threadId,
              sourceRef: `cats:${work.threadId}`,
              verifyRule: '重读该线程成员可路由状态',
              autoCloseWhen: '该成员恢复可派发，或已指派新的执行成员',
            }),
          );
        } else if (now - idleSince >= stallMinutes * 60_000) {
          derive(
            candidate({
              kind: 'member',
              title: `${work.title}：超过 ${stallMinutes} 分钟没有动静`,
              detail: latest?.content.slice(0, 1500) ?? '',
              actionLabel: '催一下',
              actionKind: 'nudge',
              workId: work.taskId,
              threadId: work.threadId,
              sourceRef: `stall:${work.threadId}`,
              verifyRule: '重读该工作线程最后一条消息时间与执行状态',
              autoCloseWhen: '执行成员再次产出消息或任务进入终态',
            }),
          );
        }
      }
    } catch {
      unverified.add(work.threadId);
      unverifiedWorks.add(work.taskId);
      if (!workRead) relatedThreads.forEach((threadId) => uncertainPrLinks.add(threadId));
    }
  }

  for (const [threadId, scope] of prScopes) {
    try {
      const prTasks = await host.tasks.list({ threadId, kind: 'pr_tracking' });
      const direct = scope.filter((work) => work.threadId === threadId);
      // A shared origin can hold unrelated Work. Only offer a nudge for a verified assignment.
      const work =
        direct.length === 1 ? direct[0] : scope.length === 1 && !uncertainPrLinks.has(threadId) ? scope[0] : undefined;
      for (const pr of prTasks) {
        if (pr.status === 'blocked') {
          const linked = work && (!pr.ownerCatId || pr.ownerCatId === work.workerId) ? work : undefined;
          const prOwner = pr.userId && pr.ownerCatId && pref.threadIds.includes(threadId) &&
            pref.workerIds.includes(pr.ownerCatId) ? pr.ownerCatId : undefined;
          const nudgeTarget = linked?.workerId ?? prOwner;
          derive(
            candidate({
              kind: 'external',
              title: `${pr.title}：等外部审核`,
              detail: nudgeTarget
                ? `相关 PR 仍在等待审核或 CI，可提醒 ${nudgeTarget} 核对。`
                : '相关 PR 仍在等待审核或 CI。',
              actionLabel: nudgeTarget ? '催办' : '查看原会话',
              actionKind: nudgeTarget ? 'nudge' : 'open_review',
              ...(linked?.taskId ? { workId: linked.taskId } : {}),
              threadId,
              sourceRef: `pr:${pr.id}`,
              verifyRule: '重读该 PR 跟踪任务状态',
              autoCloseWhen: '该 PR 跟踪任务离开阻塞状态',
            }),
          );
        } else if (pr.status === 'done' && work) {
          derive(
            candidate({
              kind: 'conflict',
              title: `${work.title}：PR 已结束，但工作仍挂着`,
              detail: `${pr.title} 已经结束，这条工作却还没收口，需要核对哪一边是真的。`,
              actionLabel: '让助手核查',
              actionKind: 'open_review',
              workId: work.taskId,
              threadId,
              sourceRef: `conflict:${pr.id}`,
              verifyRule: '同时重读 PR 跟踪任务与该工作收口状态',
              autoCloseWhen: '工作收口，或 PR 跟踪任务重新打开',
            }),
          );
        }
      }
    } catch {
      unverified.add(threadId);
      unverifiedPrThreads.add(threadId);
    }
  }

  const created: Blocker[] = [];
  const resolved: Blocker[] = [];
  for (const next of found.values()) {
    const before = previous.get(next.id);
    if (next.dismissedAt === undefined && (!before || !sameBlocker(before, next))) created.push(next);
    await writeRecord(host, 'blocker', next.id, next);
    if (!before) await editIndex(host, 'blocker', next.id, true);
  }
  for (const before of previous.values()) {
    if (found.has(before.id)) continue;
    const threadId = before.threadId ?? '';
    const isPr = before.sourceRef.startsWith('pr:') || before.sourceRef.startsWith('conflict:');
    const unavailable = isPr
      ? unverifiedPrThreads.has(threadId) || (uncertainPrLinks.has(threadId) && !prScopes.has(threadId))
      : unverifiedWorks.has(before.workId ?? '');
    const work = before.workId ? works.find((item) => item.taskId === before.workId) : undefined;
    const source = work?.sourceThreadId ?? threadId;
    if (supervisionFor(policy, source) === 'muted' || supervisionFor(policy, threadId) === 'muted') continue;
    if (authorizationFor(policy, 'close_stale_tracking', source) !== 'auto') {
      // Continue to show the last evidence until the owner handles this item.
      found.set(before.id, before);
      continue;
    }
    if (unavailable) {
      found.set(before.id, before);
      continue;
    }
    const closed = { ...before, status: 'resolved' as const, verifiedAt: now };
    await writeRecord(host, 'blocker', before.id, closed);
    await editIndex(host, 'blocker', before.id, false);
    if (closed.dismissedAt === undefined) resolved.push(closed);
  }
  const open = [...found.values()].filter((row) => row.status === 'open' && row.dismissedAt === undefined);
  return { created, resolved, open, unverified: [...unverified], checkedAt: now };
}

/** Append one audit row. The index is capped so it stays bounded; rows themselves are retained. */
export async function audit(
  host: SuperagentHost,
  entry: Pick<Audit, 'actor' | 'action' | 'summary'> & { refs?: string[] },
  now = Date.now(),
) {
  const id = createHash('sha256')
    .update(`${now}|${entry.actor}|${entry.action}|${entry.summary}`)
    .digest('hex')
    .slice(0, 16);
  const row: Audit = { id, at: now, actor: entry.actor, action: entry.action, summary: entry.summary, refs: entry.refs ?? [] };
  const existing = await record(host, 'audit', id, auditSchema);
  if (existing) return existing;
  await writeRecord(host, 'audit', id, row);
  await editIndex(host, 'audit', id, true);
  const all = await records(host, 'audit', auditSchema);
  if (all.length > AUDIT_INDEX_LIMIT) {
    const oldest = [...all].sort((a, b) => a.at - b.at).slice(0, all.length - AUDIT_INDEX_LIMIT);
    for (const drop of oldest) await editIndex(host, 'audit', drop.id, false);
  }
  return row;
}
