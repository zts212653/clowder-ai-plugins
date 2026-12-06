import { createHash } from 'node:crypto';
import type { PluginMessageDelivery } from '@clowder-ai/plugin-contract';
import { z } from 'zod';
import { assertSourceGoalStages } from './gates.js';
import { workerInstructions } from './instructions.js';
import { audit } from './patrol.js';
import { followsEvents, readPolicy, routingAllowed } from './policy.js';
import type { SuperagentHost } from './runtime.js';
import {
  editQueue,
  inboxSchema,
  type Preferences,
  type planSchema,
  questionSchema,
  read,
  records,
  type WorkLink,
  workSchema,
} from './state.js';

export function send(host: SuperagentHost, threadId: string, key: string, content: string, workerId?: string) {
  return host.messaging.send({
    threadId,
    identity: 'superagent',
    idempotencyKey: key,
    ...(workerId ? { wake: { catId: workerId, exact: true as const } } : {}),
    payload: {
      provenance: { epistemicStatus: 'observation' },
      elements: [{ elementId: 'content', kind: 'text', payload: { text: content } }],
    },
  });
}

export async function isHumanIntake(host: SuperagentHost, delivery: PluginMessageDelivery) {
  const actor = delivery.envelope.actor;
  if (actor.kind !== 'user') return false;
  const source = await host.messaging.get(delivery.envelope.messageId);
  return !source || (!source.catId && source.userId === actor.id && source.threadId === delivery.threadId);
}

export async function wasMemberAdmission(host: SuperagentHost, work: WorkLink) {
  return Boolean((await host.messaging.get(work.sourceMessageId))?.catId);
}

export async function findWork(host: SuperagentHost, workId: string) {
  const task = await host.tasks.get({ id: workId });
  if (!task?.entrustedWork) throw new Error('Canonical Work unavailable');
  const prefix = `superagent:${host.pluginInstanceId}:`;
  if (!task.subjectKey?.startsWith(prefix)) throw new Error('Unknown Superagent Work');
  const key = task.subjectKey.slice(prefix.length);
  if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('Invalid Superagent Work identity');
  const work = await read(host, `work:${key}`, workSchema);
  if (!work || work.taskId !== task.id) throw new Error('Unknown Superagent Work');
  if (task.threadId !== work.threadId || task.ownerCatId !== work.workerId)
    throw new Error('Canonical Work owner changed');
  return { work, task };
}

export async function finishWork(
  host: SuperagentHost,
  { work, task }: Awaited<ReturnType<typeof findWork>>,
  evidenceRef: string,
) {
  const closure = task.entrustedWork?.closure.state;
  if (closure === 'open') {
    const updated = await host.tasks.update(task.id, {
      entrustedWork: {
        expectedRevision: task.entrustedWork!.revision,
        closure: {
          state: 'satisfied',
          condition: '用户接受交付结果',
          expectedSignal: 'explicit-owner-acceptance',
          evidenceRefs: [evidenceRef],
        },
      },
    });
    if (!updated) throw new Error('交付状态已变化，请刷新后再验收。');
  } else if (closure !== 'satisfied') {
    throw new Error('这件工作已经收口。');
  }
  await clearWorkQuestions(host, work);
  await editQueue(host, 'works', work.key, false);
}

export async function clearWorkQuestions(host: SuperagentHost, work: WorkLink, keepId?: string) {
  for (const question of (await records(host, 'question', questionSchema)).filter(
    (row) => row.workId && (row.workId === work.taskId || row.workId === work.key) && !row.resolved && row.id !== keepId,
  )) {
    await host.storage.set(`question:${question.id}`, { ...question, resolved: true });
    await editQueue(host, 'questions', question.id, false);
  }
}

export async function recordDelivery(host: SuperagentHost, work: WorkLink, messageId?: string) {
  if (work.deliveredMessageId === messageId) return;
  const { deliveredMessageId: _oldDelivery, ...next } = work;
  await host.storage.set(`work:${work.key}`, { ...next, ...(messageId ? { deliveredMessageId: messageId } : {}) });
}

export function briefResult(content: string) {
  if (content.length <= 600) return content;
  const paragraph = content.split(/\n\s*\n/, 1)[0]!;
  return `原文节选：${paragraph.slice(0, 400)}…`;
}

export const threadHref = (threadId: string) => `/thread/${encodeURIComponent(threadId)}`;

export async function notification(
  host: SuperagentHost,
  sourceThreadId: string,
  title: string,
  content: string,
  nextStep: string,
  background?: string,
) {
  const source = await host.threads.get(sourceThreadId);
  const label = (source?.title ?? '原会话暂不可用').replace(/[\[\]\\]/g, '\\$&');
  return [
    `【${title}】`,
    `来自：${source ? `[${label}](${threadHref(sourceThreadId)})` : label}`,
    ...(background ? [`背景：${background.slice(0, 180)}`] : []),
    briefResult(content),
    `下一步：${nextStep}`,
  ].join('\n');
}

export async function publish(
  host: SuperagentHost,
  mainThreadId: string,
  work: Pick<WorkLink, 'sourceThreadId' | 'taskId'> & Partial<Pick<WorkLink, 'threadId' | 'title' | 'outcome'>>,
  key: string,
  content: string,
  kind: boolean | 'question' | 'result' | 'error' = false,
) {
  const question = kind === true || kind === 'question' || kind === 'result';
  const title = kind === 'result' ? '待验收' : question ? '需要你确认' : '处理受阻';
  const nextStep = kind === 'result' ? '请在原会话验收结果，或说明需要调整的地方。'
    : question ? '请在原会话回复这个问题。' : '请在原会话核对进展，决定是否重试。';
  const direct = work.sourceThreadId === mainThreadId;
  const detailThread = direct && content.length > 600 && work.threadId !== mainThreadId ? work.threadId : undefined;
  if (detailThread) await send(host, detailThread, `${key}:details`, content);
  const compact = await notification(host, work.sourceThreadId, work.title ? `${title} · ${work.title}` : title,
    content, nextStep, work.outcome);
  const directText = detailThread ? `${compact}\n[查看完整结果](${threadHref(detailThread)})` : compact;
  const original = await send(host, work.sourceThreadId, `${key}:source`,
    direct && (detailThread || content.length <= 600) ? directText : content);
  if (!direct) await send(host, mainThreadId, `${key}:main`, compact);
  if (question) {
    await host.storage.compareAndSet(`question:${key}`, null, {
      id: key,
      workId: work.taskId,
      sourceThreadId: work.sourceThreadId,
      content,
      ...(kind === 'result' ? { kind: 'result' } : {}),
      resolved: false,
    });
    await editQueue(host, 'questions', key, true);
  }
  return original;
}

export async function applyPlan(
  host: SuperagentHost,
  preferences: Preferences,
  mainThreadId: string,
  plan: z.infer<typeof planSchema>,
) {
  const inbox = await read(host, `inbox:${plan.eventId}`, inboxSchema);
  if (!inbox) throw new Error('Source event unavailable');
  if (inbox.phase === 'confirming') return false;
  const origin = inbox.delivery.threadId;
  const actor = inbox.delivery.envelope.actor;
  const ownerMessage = await isHumanIntake(host, inbox.delivery);
  const confirmedConsole = actor.kind === 'plugin' && actor.id === host.pluginInstanceId &&
    inbox.consoleIntent === 'route_work' && Boolean(inbox.confirmedBy);
  const progressKey = `watchdog:plan-progress:${plan.eventId}`;
  const nextDecision = (await read(host, progressKey, z.number().int().nonnegative())) ?? 0;
  let retainedWorks: WorkLink[] | undefined;
  for (const [index, decision] of plan.decisions.entries()) {
    if (index < nextDecision) continue;
    const key = createHash('sha256')
      .update(JSON.stringify([host.pluginInstanceId, plan.eventId, index]))
      .digest('hex');
    if (decision.kind === 'start' && !ownerMessage && !confirmedConsole) {
      await host.storage.set(`refused-start:${key}`, {
        eventId: plan.eventId, sourceMessageId: inbox.delivery.envelope.messageId, reason: 'non-user-source',
      });
      await host.storage.set(progressKey, index + 1);
      continue;
    }
    if (decision.kind !== 'ignore' && decision.kind !== 'start' && decision.workId) {
      retainedWorks ??= await records(host, 'work', workSchema);
      const retained = retainedWorks.find((work) => work.taskId === decision.workId || work.key === decision.workId);
      if (retained && await wasMemberAdmission(host, retained)) {
        await host.storage.set(`refused-decision:${key}`, {
          eventId: plan.eventId, workId: decision.workId, reason: 'non-user-admission',
        });
        await clearWorkQuestions(host, retained);
        await host.storage.set(progressKey, index + 1);
        continue;
      }
    }
    const policy = await readPolicy(host);
    const routeAuthority = { confirmed: Boolean(inbox.confirmedBy), ownerMessage };
    const hold = async (action: 'policy_work_deferred' | 'policy_work_denied', summary: string) => {
      await audit(host, {
        actor: 'system', action, summary, refs: [plan.eventId, origin, `message:${inbox.delivery.envelope.messageId}`],
      }, inbox.receivedAt + index);
      return false;
    };
    if (!followsEvents(policy.policy, origin)) {
      return hold('policy_work_denied', '当前监管模式不允许执行此已排队的计划，保留原请求。');
    }
    if ((decision.kind === 'start' || decision.kind === 'follow_up') &&
        !routingAllowed(policy, { ...routeAuthority, threadId: origin })) {
      return hold('policy_work_denied', '此计划尚未取得当前策略要求的派发授权，保留原请求。');
    }
    let answeredQuestion: z.infer<typeof questionSchema> | undefined;
    const completeDecision = async () => {
      if (answeredQuestion) {
        await host.storage.set(`question:${answeredQuestion.id}`, { ...answeredQuestion, resolved: true });
        await editQueue(host, 'questions', answeredQuestion.id, false);
      }
      await host.storage.set(progressKey, index + 1);
    };
    if ((decision.kind === 'start' || decision.kind === 'ignore') && decision.questionId) {
      const question = await read(host, `question:${decision.questionId}`, questionSchema);
      if (!question || question.workId || (!ownerMessage && !confirmedConsole))
        throw new Error('Only a human answer can resolve an intake question');
      answeredQuestion = question;
    }
    if (decision.kind === 'ignore') {
      await completeDecision();
      continue;
    }
    if (decision.kind === 'ask' && !decision.workId) {
      await publish(host, mainThreadId, { sourceThreadId: inbox.delivery.threadId }, key, decision.content, true);
      await completeDecision();
      continue;
    }
    if (decision.kind === 'start') {
      if ((origin !== mainThreadId && !preferences.threadIds.includes(origin)) || !preferences.workerIds.includes(decision.workerId)) {
        return hold('policy_work_denied', '原会话或执行成员已离开授权范围，保留原请求。');
      }
      let work = await read(host, `work:${key}`, workSchema);
      if (!work?.taskId) {
        const prefix = `superagent:${host.pluginInstanceId}:`;
        const active = (await host.tasks.list({ kind: 'work' })).filter((task) =>
          task.subjectKey?.startsWith(prefix) && (task.status === 'todo' || task.status === 'doing'));
        if (active.length >= policy.policy.wipLimit)
          return hold('policy_work_deferred', '已到并行工作上限，此委托保留在原队列。');
        await assertSourceGoalStages(host, preferences, origin);
      }
      if (!work) {
        const thread = await host.threads.create({
          title: decision.title,
          parentThreadId: inbox.delivery.threadId,
          participants: [decision.workerId],
        });
        work = {
          key,
          title: decision.title,
          outcome: decision.outcome,
          workerId: decision.workerId,
          threadId: thread.id,
          sourceThreadId: inbox.delivery.threadId,
          sourceMessageId: inbox.delivery.envelope.messageId,
        };
        await host.storage.set(`work:${key}`, work);
      }
      await editQueue(host, 'works', key, true);
      const source = await send(
        host,
        work.threadId,
        `${key}:admission`,
        `Superagent 已接住：${work.title}\n${work.outcome}\n原文引用 message:${work.sourceMessageId}（会话 ${work.sourceThreadId}）。`,
      );
      if (!work.taskId) {
        const task = await host.tasks.create(
          {
            kind: 'work',
            subjectKey: `superagent:${host.pluginInstanceId}:${key}`,
            title: work.title,
            ownerCatId: work.workerId,
            threadId: work.threadId,
            entrustedWork: {
              sourceMessageId: source.messageId,
              intendedOutcome: work.outcome,
              closure: {
                condition: '用户接受交付结果',
                expectedSignal: 'explicit-owner-acceptance',
              },
            },
          },
          { onConflict: 'update' },
        );
        work = { ...work, taskId: task.id };
        await host.storage.set(`work:${key}`, work);
      }
      await host.messaging.subscribe({
        threadId: work.threadId,
        method: 'superagent.observe',
      });
      if (!routingAllowed(await readPolicy(host), { ...routeAuthority, threadId: origin }))
        return hold('policy_work_denied', '派发前策略已变更，保留已创建的工作和原请求。');
      await send(host, work.threadId, `${key}:execute`, workerInstructions(work), work.workerId);
      await completeDecision();
      continue;
    }
    const { work, task } = await findWork(host, decision.workId!);
    if (decision.kind === 'accept') {
      if (!ownerMessage || actor.id !== task.userId)
        throw new Error('Work acceptance requires its human owner source');
      await finishWork(host, { work, task }, `message:${inbox.delivery.envelope.messageId}`);
      await completeDecision();
      continue;
    }
    if (task.entrustedWork?.closure.state !== 'open') throw new Error('Work is already terminal');
    if (decision.kind === 'follow_up') {
      const question = decision.questionId
        ? await read(host, `question:${decision.questionId}`, questionSchema)
        : undefined;
      if (decision.questionId && (!question || question.workId !== work.taskId))
        throw new Error('Question does not belong to this Work');
      const latest = await readPolicy(host);
      if (!routingAllowed(latest, { ...routeAuthority, threadId: origin }) ||
          !routingAllowed(latest, { ...routeAuthority, threadId: work.sourceThreadId }))
        return hold('policy_work_denied', '反馈或原工作不再允许派发，保留原请求。');
      await send(
        host,
        work.threadId,
        `${key}:follow-up`,
        `沿 Task ${work.taskId} 继续，原反馈 message:${inbox.delivery.envelope.messageId}：\n${decision.content}`,
        work.workerId,
      );
      await recordDelivery(host, work);
      if (decision.questionId) {
        await host.storage.set(`question:${question!.id}`, {
          ...question!,
          resolved: true,
        });
        await editQueue(host, 'questions', question!.id, false);
      }
    } else if (decision.kind === 'ask' || decision.kind === 'deliver') {
      const message = await publish(host, mainThreadId, work, key, decision.content, decision.kind === 'deliver' ? 'result' : true);
      await host.tasks.update(task.id, {
        status: 'blocked',
        entrustedWork: {
          expectedRevision: task.entrustedWork!.revision,
          progress: {
            summary: briefResult(decision.content),
            nextStep: decision.kind === 'ask' ? '等待用户决定' : '等待用户验收',
            sourceRef: `message:${message.messageId}`,
          },
        },
      });
      if (decision.kind === 'deliver') await clearWorkQuestions(host, work, key);
      await recordDelivery(host, work, decision.kind === 'deliver' ? message.messageId : undefined);
    }
    await completeDecision();
  }
  await host.storage.set(`plan:${plan.eventId}`, { ...plan, applied: true });
  await host.storage.set(`inbox:${plan.eventId}`, { ...inbox, phase: 'done' });
  await editQueue(host, 'inbox', plan.eventId, false);
  return true;
}
