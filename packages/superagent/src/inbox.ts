import { createHash } from 'node:crypto';
import type { PluginDeliveryInput, PluginMessageDelivery } from '@clowder-ai/plugin-contract';
import { z } from 'zod';
import type { SuperagentHost } from './runtime.js';
import { audit } from './patrol.js';
import { authorizationFor, authorizeAction, completeWake, followsEvents, readPolicy, reserveWake, supervisionFor } from './policy.js';
import {
  editIndex,
  editQueue,
  inboxSchema,
  planSchema,
  proposalSchema,
  type Preferences,
  type WorkLink,
  queued,
  read,
  records,
  runtimeSchema,
  saveOnce,
  workSchema,
} from './state.js';
import { isHumanIntake, notification, send, wasMemberAdmission } from './work.js';

async function needsCoordination(host: SuperagentHost, input: PluginMessageDelivery, work: WorkLink | undefined) {
  const actor = input.envelope.actor;
  if (actor.kind === 'user') return isHumanIntake(host, input);
  if (actor.kind !== 'cat' || work?.workerId === actor.id) return false;
  const response = (await host.threads.readMessages(input.threadId, { limit: 100 })).find(
    (message) => message.id === input.envelope.messageId && message.sender.catId === actor.id,
  )?.response;
  return response !== undefined && response.status !== 'processing' && response.status !== 'completed';
}

export async function observe(
  host: SuperagentHost,
  input: PluginDeliveryInput,
  pref: Preferences,
  mainThreadId: string | undefined,
  coordinationThreadId?: string,
) {
  // Execution-status IDs are opaque and are not the invocation IDs in response history.
  // The published terminal message supplies the exact response identity instead.
  if (input.kind === 'execution_status') return;
  const works = await records(host, 'work', workSchema);
  const work = works.find((entry) => entry.threadId === input.threadId);
  if (input.envelope.actor.kind === 'plugin' && input.envelope.actor.id === host.pluginInstanceId) return;
  if (
    (input.threadId === mainThreadId || input.threadId === coordinationThreadId) &&
    input.envelope.actor.kind === 'cat' &&
    input.envelope.actor.id === pref.coordinatorId
  )
    return;
  if (!pref.threadIds.includes(input.threadId) && input.threadId !== mainThreadId && !work) return;
  if (work && await wasMemberAdmission(host, work)) return;
  if (work && input.envelope.actor.kind === 'cat' && input.envelope.actor.id === work.workerId) {
    const response = (await host.threads.readMessages(input.threadId, { limit: 100 })).find(
      (message) => message.id === input.envelope.messageId && message.sender.catId === work.workerId,
    )?.response;
    if (work.taskId && response && response.status !== 'processing' && response.status !== 'completed') {
      const report = {
        workId: work.taskId,
        reportId: 'host-failure',
        kind: 'error' as const,
        content: `执行成员本轮未完成（${response.status}）。工作与历史保留，请在原工作线程检查后继续。`,
        applied: false,
        invocationId: response.executionId,
      };
      await saveOnce(host, `report:${response.executionId}:host-failure`, report);
      await editQueue(host, 'reports', `${response.executionId}:host-failure`, true);
      return;
    }
    // Native reports own progress and results. Ordinary worker narration cannot wake the coordinator.
    return;
  }
  const { policy } = await readPolicy(host);
  const source = work?.sourceThreadId ?? input.threadId;
  if (policy.mode === 'observe' || supervisionFor(policy, source) !== 'managed' ||
      !(await needsCoordination(host, input, work))) return;
  await enqueueIntake(host, input);
}

export async function enqueueIntake(
  host: SuperagentHost,
  delivery: PluginMessageDelivery,
  confirmation?: { confirmedBy: string; consoleIntent: 'reply' | 'route_work' },
) {
  const key = `inbox:${delivery.deliveryId}`;
  await host.storage.compareAndSet(key, null, {
    delivery,
    phase: 'pending',
    receivedAt: Date.now(),
    ...confirmation,
  });
  const entry = await read(host, key, inboxSchema);
  if (entry && entry.phase !== 'done') await editQueue(host, 'inbox', delivery.deliveryId, true);
}

const policyProposalId = (eventId: string) => createHash('sha256').update(`policy-plan:${eventId}`).digest('hex').slice(0, 32);

export async function holdPolicyPlan(
  host: SuperagentHost,
  plan: Pick<z.infer<typeof planSchema>, 'eventId' | 'decisions'>,
  assertCurrent: () => void | Promise<void>,
) {
  const id = policyProposalId(plan.eventId);
  const key = `inbox:${plan.eventId}`;
  const stored = await host.storage.get(key);
  if (!stored) throw new Error('原会话事件已不存在。');
  const inbox = inboxSchema.parse(stored.value);
  if (inbox.phase !== 'routed' && inbox.phase !== 'confirming') throw new Error('原会话事件已变化，请刷新。');
  await assertCurrent();
  await saveOnce(host, `plan:${plan.eventId}`, { ...plan, applied: false });
  const saved = await read(host, `plan:${plan.eventId}`, planSchema);
  if (!saved || JSON.stringify(saved.decisions) !== JSON.stringify(plan.decisions)) {
    throw new Error('原会话已有不同的工作判断，请刷新。');
  }
  const original = inbox.delivery.envelope.payload.elements.flatMap((element) =>
    element.kind === 'text' ? [element.payload.text] : []).join('\n').trim();
  const dispatch = plan.decisions.flatMap((item) => item.kind === 'start' ? [`新建《${item.title}》，交给 ${item.workerId}`]
    : item.kind === 'follow_up' ? [`继续已有工作 ${item.workId}`] : []).join('。');
  await host.storage.compareAndSet(`proposal:${id}`, null, proposalSchema.parse({
    id, createdAt: inbox.receivedAt, kind: 'route_work', status: 'pending',
    command: original.slice(0, 4000) || '继续处理原事项',
    summary: `沿原会话继续。${dispatch}`.slice(0, 1000),
    payload: { policyPlanId: plan.eventId, sourceThreadId: inbox.delivery.threadId },
  }));
  if (inbox.phase !== 'confirming') {
    const change = await host.storage.compareAndSet(key, stored.revision, { ...inbox, phase: 'confirming' });
    if (!change.applied && (await read(host, key, inboxSchema))?.phase !== 'confirming') {
      throw new Error('原会话确认状态正在变化，请按原请求重试。');
    }
  }
  const proposal = await read(host, `proposal:${id}`, proposalSchema);
  if (proposal?.status === 'pending') await editIndex(host, 'proposal', id, true);
  return { accepted: false, requiresOwnerConfirmation: true, eventId: plan.eventId, proposalId: id };
}

export async function confirmPolicyPlan(
  host: SuperagentHost,
  proposalId: string,
  eventId: string,
  ownerUserId: string,
  assertCurrent: () => void | Promise<void>,
) {
  if (proposalId !== policyProposalId(eventId)) throw new Error('原会话确认标识不一致。');
  const proposalKey = `proposal:${proposalId}`;
  const inboxKey = `inbox:${eventId}`;
  const [proposalEntry, inboxEntry, plan] = await Promise.all([
    host.storage.get(proposalKey), host.storage.get(inboxKey), read(host, `plan:${eventId}`, planSchema),
  ]);
  if (!proposalEntry || !inboxEntry || !plan) throw new Error('原会话确认或保存的判断不存在。');
  const proposal = proposalSchema.parse(proposalEntry.value);
  const inbox = inboxSchema.parse(inboxEntry.value);
  if (proposal.kind !== 'route_work' || proposal.payload.policyPlanId !== eventId ||
      proposal.payload.sourceThreadId !== inbox.delivery.threadId) throw new Error('原会话确认范围不一致。');
  if (proposal.status === 'applied' && proposal.confirmedBy === ownerUserId) return { proposal };
  if (proposal.status !== 'pending' &&
      (proposal.status !== 'confirmed' || proposal.confirmedBy !== ownerUserId)) throw new Error('本次确认已结束。');
  if (inbox.phase !== 'confirming' && inbox.confirmedBy !== ownerUserId) {
    throw new Error('原会话工作没有当前主理人的确认。');
  }
  await assertCurrent();
  authorizeAction((await readPolicy(host)).policy, {
    action: 'route_work', threadId: inbox.delivery.threadId, confirmed: true,
  });
  const confirmed = { ...proposal, status: 'confirmed' as const, confirmedBy: ownerUserId };
  if (proposal.status === 'pending' &&
      !(await host.storage.compareAndSet(proposalKey, proposalEntry.revision, confirmed)).applied) {
    throw new Error('确认状态已变化，请按原请求重试。');
  }
  if (!plan.applied) await editQueue(host, 'plans', eventId, true);
  if (inbox.phase === 'confirming') {
    const approved = { ...inbox, phase: 'routed', confirmedBy: ownerUserId, consoleIntent: 'route_work' };
    if (!(await host.storage.compareAndSet(inboxKey, inboxEntry.revision, approved)).applied) {
      throw new Error('原会话确认状态已变化，请按原请求重试。');
    }
  }
  const applied = { ...confirmed, status: 'applied' as const, appliedAt: Date.now(), result: inbox.delivery.envelope.messageId };
  await audit(host, {
    actor: 'owner', action: 'policy_work_confirmed', summary: '主理人确认沿原会话继续处理此事项。',
    refs: [eventId, inbox.delivery.threadId, `message:${applied.result}`],
  }, proposal.createdAt);
  await host.storage.set(proposalKey, applied);
  await editIndex(host, 'proposal', proposalId, false);
  return { proposal: applied };
}

export async function advanceInbox(
  host: SuperagentHost,
  pref: Preferences,
  mainThreadId: string,
  current: () => void,
  coordinationThreadId?: string,
) {
  if (!pref.coordinatorId) return;
  const inbox = await queued(host, 'inbox', 'inbox:', inboxSchema);
  const routed = inbox.find((entry) => entry.phase === 'routed');
  if (routed) {
    const response = (await host.threads.readMessages(routed.coordinationThreadId ?? mainThreadId, { limit: 100 })).find(
      (message) =>
        message.sender.catId === pref.coordinatorId &&
        message.response?.inputMessageIds.includes(routed.wakeMessageId ?? routed.delivery.envelope.messageId),
    );
    if (response?.response && response.response.status !== 'processing') {
      if (routed.consoleIntent === 'reply' && response.response.status === 'completed') {
        await host.storage.set(`inbox:${routed.delivery.deliveryId}`, { ...routed, phase: 'done' });
        await editQueue(host, 'inbox', routed.delivery.deliveryId, false);
        return;
      }
      current();
      await send(host, mainThreadId, `coordination-failure:${routed.delivery.deliveryId}:${routed.attempt}`,
        await notification(host, routed.delivery.threadId, '跟进未完成',
          '助手本轮未完成判断，原消息与已有工作已保留。',
          '如需继续，请在插件设置的「恢复处理」中确认重试未完成的判断。'));
      await host.storage.set(`inbox:${routed.delivery.deliveryId}`, {
        ...routed,
        phase: 'failed',
      });
      throw new Error(`协调成员本轮已结束（${response.response.status}），尚未记录判断。可在插件设置中重试本次判断。`);
    }
    return;
  }
  const pending = inbox.filter((entry) => entry.phase === 'pending').sort((a, b) => a.receivedAt - b.receivedAt);
  if (!pending.length) return;
  const works = await records(host, 'work', workSchema);
  for (const next of pending) {
    const { policy, revision } = await readPolicy(host);
    if (policy.mode === 'paused') return;
    const id = next.delivery.deliveryId;
    const threadId = next.delivery.threadId;
    const work = works.find((entry) => entry.threadId === threadId);
    const source = work?.sourceThreadId ?? threadId;
    const applicable = pref.threadIds.includes(threadId) || threadId === mainThreadId || work;
    const action = next.consoleIntent === 'route_work' ? 'route_work' : 'reply';
    const confirmedConsole = next.confirmedBy && next.delivery.envelope.actor.kind === 'plugin' &&
      next.delivery.envelope.actor.id === host.pluginInstanceId;
    if (!applicable || !followsEvents(policy, source) || authorizationFor(policy, action, source) === 'deny' ||
        (work && await wasMemberAdmission(host, work)) ||
        (!confirmedConsole && !(await needsCoordination(host, next.delivery, work)))) {
      await audit(host, {
        actor: 'system', action: 'policy_intake_skipped', summary: '会话范围或监管策略不再允许此事件唤醒协调成员。',
        refs: [source, `message:${next.delivery.envelope.messageId}`],
      }, next.receivedAt);
      await host.storage.set(`inbox:${id}`, { ...next, phase: 'done' });
      await editQueue(host, 'inbox', id, false);
      continue;
    }
    let wakeMessageId = next.delivery.envelope.messageId;
    const wakeThreadId = !next.confirmedBy && threadId !== mainThreadId
      ? next.coordinationThreadId ?? coordinationThreadId ?? mainThreadId : mainThreadId;
    if (threadId !== mainThreadId || next.attempt > 0 || next.confirmedBy) {
      const dispatchId = `coordinate:${id}:${next.attempt}`;
      const request = {
        id: dispatchId,
        card: work?.taskId ? `work:${work.taskId}` : `intake:${id}`,
        coordinatorThreadId: wakeThreadId,
        automatic: !next.confirmedBy && !next.attempt,
      };
      const reservation = await reserveWake(host, policy, request);
      if (!reservation.allowed) {
        await audit(host, {
          actor: 'system', action: 'policy_wake_deferred',
          summary: reservation.reason === 'daily_limit' ? '协调成员达到当日唤醒上限，事件继续排队。' : '工作仍在冷静期，事件继续排队。',
          refs: [source, `message:${next.delivery.envelope.messageId}`],
        }, next.receivedAt);
        if (reservation.reason === 'daily_limit') return;
        continue;
      }
      const latest = await readPolicy(host);
      if (!followsEvents(latest.policy, source) || authorizationFor(latest.policy, action, source) === 'deny') continue;
      if (latest.revision !== revision && !(await reserveWake(host, latest.policy, request)).allowed) continue;
      const command = next.delivery.envelope.payload.elements
        .flatMap((element) => element.kind === 'text' ? [element.payload.text] : [])
        .join('\n');
      current();
      const sent = await send(
        host,
        wakeThreadId,
        dispatchId,
        next.confirmedBy
          ? [
              `主理人已确认指挥台事件 ${id}。`,
              next.consoleIntent === 'reply' ? '请直接回答询问。' : '请查看事件并推进，已有事项沿原工作继续。',
              command,
            ].join('\n')
          : [
              `Superagent 收到待处理事件：${JSON.stringify({
                eventId: id, sourceThreadId: threadId, sourceMessageId: next.delivery.envelope.messageId,
              })}`,
              '先用 plugin_list_tools 读取 official.superagent，再通过 plugin_call 调用 superagent_inspect 和 superagent_route。已有事项沿原工作继续。',
              `允许处理的范围：${pref.responsibility}`,
              '越界操作与高风险动作须沿原授权入口处理。',
            ].join('\n'),
        pref.coordinatorId,
      );
      wakeMessageId = sent.messageId;
      await completeWake(host, dispatchId, sent.messageId);
    }
    await host.storage.set(`inbox:${id}`, { ...next, wakeMessageId, coordinationThreadId: wakeThreadId, phase: 'routed' });
    return;
  }
}

export async function clearRecoveredError(host: SuperagentHost) {
  const runtime = await read(host, 'runtime', runtimeSchema);
  if (
    runtime?.error &&
    !(await queued(host, 'inbox', 'inbox:', inboxSchema)).some((entry) => entry.phase === 'failed')
  ) {
    const { error: _previousError, ...recovered } = runtime;
    await host.storage.set('runtime', recovered);
  }
}
