import { isPluginDeliveryInput } from '@clowder-ai/plugin-contract';
import type { ModulePluginHostShape, PluginModuleActivationShape } from '@clowder-ai/plugin-sdk';
import { flushArtifactReviews } from './artifacts.js';
import { createConsole } from './console.js';
import { assertSourceGoalStages } from './gates.js';
import { advanceInbox, clearRecoveredError, holdPolicyPlan, observe } from './inbox.js';
import { coordinatorInstructions } from './instructions.js';
import { audit, patrol } from './patrol.js';
import { authorizationFor, followsEvents, readPolicy, routingAllowed, supervisionFor } from './policy.js';
import { watchScope } from './scope.js';
import { createSettings } from './settings.js';
import {
  editQueue,
  inboxSchema,
  planSchema,
  questionSchema,
  queued,
  read,
  readPreferences,
  records,
  reportSchema,
  runtimeSchema,
  saveOnce,
  workSchema,
} from './state.js';
import {
  applyPlan, briefResult, clearWorkQuestions, findWork, isHumanIntake, publish, recordDelivery, send, wasMemberAdmission,
} from './work.js';

/** The zero-LLM patrol re-reads every tracked source at most this often. */
const PATROL_INTERVAL_MS = 30_000;

export type SuperagentHost = Pick<ModulePluginHostShape, 'pluginInstanceId' | 'config' | 'log'> & {
  storage: Pick<ModulePluginHostShape['storage'], 'get' | 'set' | 'compareAndSet'>;
  messaging: Pick<ModulePluginHostShape['messaging'], 'get' | 'send' | 'subscribe' | 'unsubscribe'>;
  threads: Pick<
    ModulePluginHostShape['threads'],
    'get' | 'list' | 'create' | 'update' | 'readMessages' | 'getCats'
  >;
  tasks: Pick<ModulePluginHostShape['tasks'], 'get' | 'list' | 'create' | 'update'>;
};

export async function startSuperagent(host: SuperagentHost): Promise<PluginModuleActivationShape> {
  let stopped = false;
  let tail = Promise.resolve();
  let reconciliation = Promise.resolve();
  let introducedMainThreadId: string | undefined;
  const subscribed = new Set<string>();
  const publishPatrolNotice = async (threadId: string, notice: { id: string; text: string }) => {
    await send(host, threadId, `patrol:${notice.id}`, notice.text);
    const { patrolNotice: _sent, ...runtime } = (await read(host, 'runtime', runtimeSchema)) ?? {};
    await host.storage.set('runtime', runtime);
  };
  const current = () => {
    if (stopped) throw new Error('Superagent stopped');
  };
  const preferences = async () => {
    const pref = await readPreferences(host);
    return { ...pref, ...await watchScope(host, pref) };
  };
  const reconcile = () => {
    const run = reconciliation.then(async () => {
      current();
      const [pref, { policy }] = await Promise.all([preferences(), readPolicy(host)]);
      let runtime = (await read(host, 'runtime', runtimeSchema)) ?? {};
      if (!runtime.mainThreadId && pref.coordinatorId) {
        const main = await host.threads.create({
          title: pref.name,
          participants: [pref.coordinatorId],
        });
        runtime = { ...runtime, mainThreadId: main.id };
        await host.storage.set('runtime', runtime);
      }
      let coordinationThreadId: string | undefined;
      if (runtime.mainThreadId) {
        const main = await host.threads.get(runtime.mainThreadId);
        if (!main) throw new Error('Bot conversation unavailable');
        const preferredCats = pref.coordinatorId ? [pref.coordinatorId] : [];
        if (main.title !== pref.name || JSON.stringify(main.preferredCats) !== JSON.stringify(preferredCats))
          await host.threads.update(main.id, { title: pref.name, preferredCats });
        const title = `${pref.name} · 内部协调`;
        if (!runtime.coordinationThreadId && pref.coordinatorId) {
          const coordination = await host.threads.create({ title, parentThreadId: main.id, participants: preferredCats });
          runtime = { ...runtime, coordinationThreadId: coordination.id };
          await host.storage.set('runtime', runtime);
        }
        if (runtime.coordinationThreadId) {
          const coordination = await host.threads.get(runtime.coordinationThreadId);
          if (coordination) {
            coordinationThreadId = coordination.id;
            if (coordination.title !== title || JSON.stringify(coordination.preferredCats) !== JSON.stringify(preferredCats))
              await host.threads.update(coordination.id, { title, preferredCats });
          }
        }
      }
      const works = await records(host, 'work', workSchema);
      const wanted = new Set([
        ...(pref.enabled || pref.started ? pref.threadIds.filter((id) => supervisionFor(policy, id) !== 'muted') : []),
        ...works.map((work) => work.threadId),
        ...(runtime.mainThreadId ? [runtime.mainThreadId] : []),
      ]);
      for (const id of [...subscribed].filter((id) => !wanted.has(id))) {
        await host.messaging.unsubscribe({ threadId: id });
        subscribed.delete(id);
      }
      for (const id of [...wanted].filter((id) => !subscribed.has(id))) {
        await host.messaging.subscribe({
          threadId: id,
          method: 'superagent.observe',
        });
        subscribed.add(id);
      }
      if (runtime.mainThreadId && pref.coordinatorId && introducedMainThreadId !== runtime.mainThreadId &&
          policy.mode !== 'observe' && policy.mode !== 'paused') {
        const status = runtime.error
          ? '上轮跟进未完成，原事件与工作已保留。请到插件设置的“恢复处理”重试本次判断。'
          : pref.enabled
            ? `正在值守你选定的 ${pref.threadIds.length} 个会话。`
            : pref.started
              ? '当前已暂停新接单与派发，已有工作与历史保留。'
              : '请在插件设置中选好助手、执行成员和会话，再确认开始跟进。';
        await send(host, runtime.mainThreadId, `introduction:${runtime.mainThreadId}`, `「${pref.name}」助手会话已准备好。\n${status}`);
        introducedMainThreadId = runtime.mainThreadId;
      }
      return { pref, runtime, works, policy, coordinationThreadId };
    });
    reconciliation = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
  const tick = () => {
    const run = tail.then(async () => {
      current();
      const { pref, runtime, works, policy, coordinationThreadId } = await reconcile();
      if (!runtime.mainThreadId) return;
      for (const report of await queued(host, 'reports', 'report:', reportSchema)) {
        current();
        const key = `${report.invocationId}:${report.reportId}`;
        if (report.applied) {
          await editQueue(host, 'reports', key, false);
          continue;
        }
        const retained = works.find((work) => work.taskId === report.workId || work.key === report.workId);
        if (retained && await wasMemberAdmission(host, retained)) {
          await host.storage.set(`refused-report:${key}`, { workId: report.workId, reason: 'non-user-admission' });
          await host.storage.set(`report:${key}`, { ...report, applied: true });
          await editQueue(host, 'reports', key, false);
          continue;
        }
        const { work, task } = await findWork(host, report.workId);
        if (task.entrustedWork?.closure.state !== 'open') {
          await host.storage.set(`report:${key}`, { ...report, applied: true });
          await editQueue(host, 'reports', key, false);
          continue;
        }
        const message =
          report.kind === 'progress'
            ? await send(host, work.threadId, `${key}:progress`, report.content)
            : await publish(
                host,
                runtime.mainThreadId,
                work,
                key,
                report.content,
                report.kind === 'result' ? 'result' : report.kind === 'question' ? 'question' : 'error',
              );
        if (task.entrustedWork?.closure.state === 'open')
          await host.tasks.update(task.id, {
            status: report.kind === 'progress' ? 'doing' : 'blocked',
            entrustedWork: {
              expectedRevision: task.entrustedWork.revision,
              progress: {
                summary: briefResult(report.content),
                nextStep:
                  report.kind === 'result'
                    ? '等待用户验收'
                    : report.kind === 'question'
                      ? '等待用户决定'
                      : '沿原工作继续',
                sourceRef: `message:${message.messageId}`,
              },
            },
          });
        if (report.kind !== 'question') await clearWorkQuestions(host, work, report.kind === 'result' ? key : undefined);
        await recordDelivery(host, work, report.kind === 'result' ? message.messageId : undefined);
        await host.storage.set(`report:${key}`, { ...report, applied: true });
        await editQueue(host, 'reports', key, false);
      }
      if (!pref.enabled || !pref.coordinatorId || policy.mode === 'paused') return;
      const postPatrolNotice = async () => {
        const latest = (await readPolicy(host)).policy;
        return latest.mode !== 'observe' && latest.mode !== 'paused' &&
          authorizationFor(latest, 'escalate_to_board', runtime.mainThreadId) === 'auto';
      };
      if (runtime.patrolNotice && await postPatrolNotice()) {
        await publishPatrolNotice(runtime.mainThreadId, runtime.patrolNotice);
      }
      // The zero-LLM patrol re-derives blockers from their sources. It runs on a
      // throttle so a 3s tick does not re-read every thread on every pass.
      const now = Date.now();
      if (!runtime.lastPatrolAt || now - runtime.lastPatrolAt >= PATROL_INTERVAL_MS) {
        current();
        const result = await patrol(host, pref, now, policy);
        await flushArtifactReviews(host);
        const surfaced = result.created.filter((row) => !row.snoozedUntil || row.snoozedUntil <= now);
        let notice: { id: string; text: string } | undefined;
        if (surfaced.length || result.resolved.length) {
          const entry = await audit(host, {
            actor: 'patrol',
            action: 'patrol_reconciled',
            summary: `巡检复核阻塞：新增或更新 ${surfaced.length} 项，自动收口 ${result.resolved.length} 项。`,
            refs: [...surfaced.map((row) => row.id), ...result.resolved.map((row) => row.id)],
          }, now);
          const managed = (row: (typeof surfaced)[number]) => {
            const work = row.workId ? works.find((item) => item.taskId === row.workId) : undefined;
            const source = work?.sourceThreadId ?? row.threadId;
            return !source || followsEvents(policy, source);
          };
          const additions = surfaced.filter(managed);
          const closures = result.resolved.filter(managed);
          if ((additions.length || closures.length) && await postPatrolNotice()) {
            notice = {
              id: entry.id,
              text: [
                `巡检复核阻塞：新增或更新 ${additions.length} 项，自动收口 ${closures.length} 项。`,
                ...[
                  ...additions.map((row) => `待跟进：${row.title}`),
                  ...closures.map((row) => `已收口：${row.title}`),
                ].slice(0, 8),
              ].join('\n'),
            };
          }
        }
        await host.storage.set('runtime', {
          ...(await read(host, 'runtime', runtimeSchema)) ?? {},
          lastPatrolAt: now,
          ...(notice ? { patrolNotice: notice } : {}),
        });
        if (notice) await publishPatrolNotice(runtime.mainThreadId, notice);
      }
      for (const plan of await queued(host, 'plans', 'plan:', planSchema)) {
        current();
        if (!plan.applied && !(await applyPlan(host, pref, runtime.mainThreadId, plan))) continue;
        await editQueue(host, 'plans', plan.eventId, false);
      }
      current();
      await advanceInbox(host, pref, runtime.mainThreadId, current, coordinationThreadId);
    });
    const completed = run.then(() => clearRecoveredError(host));
    tail = completed.then(
      () => undefined,
      async (error: unknown) => {
        host.log('error', 'Superagent deterministic processing failed', {
          reason: error instanceof Error ? error.message : 'unknown',
        });
        if (!stopped) {
          const runtime = (await read(host, 'runtime', runtimeSchema)) ?? {};
          await host.storage.set('runtime', {
            ...runtime,
            error: error instanceof Error ? error.message : '处理失败',
          });
        }
      },
    );
    return completed.then(
      () => undefined,
      async (error: unknown) => {
        await tail;
        throw error;
      },
    );
  };
  await reconcile();
  return {
    configRefresh: async () => {
      await reconcile();
    },
    actions: {
      ...createSettings(host, preferences, reconcile, current),
      ...createConsole(host, preferences, current),
      async 'superagent.observe'(input) {
        current();
        if (!isPluginDeliveryInput(input)) throw new Error('Invalid Superagent delivery');
        const { pref, runtime } = await reconcile();
        if (input.threadId !== runtime.coordinationThreadId) await observe(host, input, pref, runtime.mainThreadId);
        return { deliveryId: input.deliveryId };
      },
      'superagent.tick': tick,
      async 'superagent.inspect'(_input, context) {
        current();
        if (!context || context.toolExecutionPolicy)
          throw new Error('Superagent requires an ordinary member invocation');
        await context.assertCurrent();
        const { pref, runtime, works } = await reconcile();
        const coordinator = context.catId === pref.coordinatorId &&
          (context.threadId === runtime.mainThreadId || context.threadId === runtime.coordinationThreadId);
        const selected = coordinator
          ? works
          : works.filter((work) => work.workerId === context.catId && work.threadId === context.threadId);
        if (!coordinator && selected.length === 0) throw new Error('Invocation is outside Superagent work');
        const tasks = await Promise.all(
          selected.filter((work) => work.taskId).map((work) => host.tasks.get({ id: work.taskId! })),
        );
        const inbox = coordinator
          ? (await queued(host, 'inbox', 'inbox:', inboxSchema)).filter((entry) => entry.phase !== 'done')
          : [];
        const sources = coordinator
          ? await Promise.all(
              [...new Set(inbox.map((entry) => entry.delivery.threadId))].map(async (threadId) => ({
                threadId,
                recent: await host.threads.readMessages(threadId, { limit: 20 }),
                existingWork: await host.tasks.list({ threadId, kind: 'work' }),
              })),
            )
          : [];
        return {
          instructions: coordinator ? coordinatorInstructions : '沿原 Task 执行，用 superagent_report 回报。',
          preferences: pref,
          works: selected,
          tasks,
          ...(coordinator
            ? {
                inbox,
                sources,
                questions: (await records(host, 'question', questionSchema)).filter((q) => !q.resolved),
              }
            : {}),
        };
      },
      async 'superagent.route'(input, context) {
        current();
        const plan = planSchema.omit({ applied: true }).parse(input);
        const pref = await preferences();
        const runtime = await read(host, 'runtime', runtimeSchema);
        if (
          !context ||
          context.toolExecutionPolicy ||
          (context.threadId !== runtime?.mainThreadId && context.threadId !== runtime?.coordinationThreadId) ||
          context.catId !== pref.coordinatorId
        )
          throw new Error('Only the configured coordinator can route work');
        await context.assertCurrent();
        const eventKey = `inbox:${plan.eventId}`;
        const eventEntry = await host.storage.get(eventKey);
        if (!eventEntry) throw new Error('Unknown source event');
        const event = inboxSchema.parse(eventEntry.value);
        if (event.consoleIntent === 'reply' && plan.decisions.some((decision) => decision.kind !== 'ignore'))
          throw new Error('这次指挥台确认仅授权对话回复。');
        const actor = event.delivery.envelope.actor;
        const ownerConsole = actor.kind === 'plugin' && actor.id === host.pluginInstanceId &&
          event.confirmedBy === context.userId && event.consoleIntent === 'route_work';
        if (plan.decisions.some((decision) => decision.kind === 'start') && !ownerConsole &&
            (actor.id !== context.userId || !(await isHumanIntake(host, event.delivery)))) {
          throw new Error('新的工作必须来自当前用户的明确委托。');
        }
        if (event.confirmedBy && plan.decisions.some((decision) => decision.kind === 'accept'))
          throw new Error('请通过工作验收按钮确认交付。');
        const workIds = plan.decisions.flatMap((decision) => 'workId' in decision && decision.workId ? [decision.workId] : []);
        if (workIds.length) {
          const canonical = new Set((await records(host, 'work', workSchema)).map((work) => work.taskId));
          if (workIds.some((id) => !canonical.has(id)))
            throw new Error('workId 必须使用 inspect.works[].taskId 的 canonical Task 编号，不能使用内部 key');
        }
        const policy = await readPolicy(host);
        const origin = event.delivery.threadId;
        const dispatches = plan.decisions.some((decision) => decision.kind === 'start' || decision.kind === 'follow_up');
        const permission = authorizationFor(policy.policy, 'route_work', origin);
        if (!followsEvents(policy.policy, origin) || (dispatches && permission === 'deny')) {
          await context.assertCurrent();
          await audit(host, {
            actor: 'system', action: 'policy_work_denied',
            summary: '当前监管策略禁止此次派发，保留原会话证据。',
            refs: [origin, `message:${event.delivery.envelope.messageId}`],
          }, event.receivedAt);
          if (event.phase !== 'confirming' && event.phase !== 'done' &&
              (await host.storage.compareAndSet(eventKey, eventEntry.revision, { ...event, phase: 'done' })).applied) {
            await editQueue(host, 'inbox', plan.eventId, false);
          }
          return { accepted: false, reason: 'policy_denied', eventId: plan.eventId };
        }
        if (plan.decisions.some((decision) => decision.kind === 'start')) {
          if (plan.decisions.some((decision) => decision.kind === 'start' && !pref.workerIds.includes(decision.workerId)))
            throw new Error('Worker is outside configured scope');
          await assertSourceGoalStages(host, pref, origin);
        }
        if (event.phase === 'confirming' || (dispatches && !routingAllowed(policy, {
          threadId: origin, confirmed: Boolean(event.confirmedBy), ownerMessage: event.delivery.envelope.actor.kind === 'user',
        }))) {
          const confirmation = await holdPolicyPlan(host, plan, () => context.assertCurrent());
          await audit(host, {
            actor: 'system', action: 'policy_work_confirmation_requested',
            summary: '派发等待主理人确认，原会话与工作判断已保留。',
            refs: [origin, `message:${event.delivery.envelope.messageId}`, confirmation.proposalId],
          }, event.receivedAt);
          return confirmation;
        }
        const before = await read(host, `plan:${plan.eventId}`, planSchema);
        if (before) {
          if (JSON.stringify(before.decisions) !== JSON.stringify(plan.decisions))
            throw new Error('Superagent decision conflict');
        } else
          await saveOnce(host, `plan:${plan.eventId}`, {
            ...plan,
            applied: false,
          });
        if (!before?.applied) await editQueue(host, 'plans', plan.eventId, true);
        return { accepted: true, eventId: plan.eventId };
      },
      async 'superagent.report'(input, context) {
        current();
        const value = reportSchema.omit({ applied: true, invocationId: true }).parse(input);
        const { work } = await findWork(host, value.workId);
        if (
          !context ||
          context.toolExecutionPolicy ||
          context.threadId !== work.threadId ||
          context.catId !== work.workerId
        )
          throw new Error('Only the assigned worker can report this Work');
        await context.assertCurrent();
        const report = {
          ...value,
          applied: false,
          invocationId: context.invocationId,
        };
        await saveOnce(host, `report:${context.invocationId}:${value.reportId}`, report);
        await editQueue(host, 'reports', `${context.invocationId}:${value.reportId}`, true);
        if (value.kind !== 'progress')
          await host.storage.set(`terminal:${context.invocationId}`, {
            workId: value.workId,
          });
        return { accepted: true, workId: value.workId };
      },
      async 'superagent.view'() {
        current();
        const pref = await preferences();
        const runtime = await read(host, 'runtime', runtimeSchema);
        const ready =
          pref.coordinatorId && pref.threadIds.length && pref.workerIds.length && pref.responsibility.trim();
        const threadId = runtime?.mainThreadId ?? null;
        const canOpen = !!threadId && !!ready && !runtime?.error;
        // The console reads component-shaped data through its declared webhook route.
        return {
          status: 200,
          headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
          body: JSON.stringify({
            kind: canOpen ? 'thread' : 'go',
            target: canOpen ? { id: threadId } : { page: 'extItem-official.superagent' },
            label: pref.name,
            threadId: runtime?.mainThreadId ?? null,
            status: runtime?.error ? 'error' : !ready ? 'setup' : pref.enabled ? 'listening' : 'paused',
            detail: runtime?.error,
            badgeCount: (await records(host, 'question', questionSchema)).filter((q) => !q.resolved).length,
          }),
        };
      },
    },
    async stop() {
      stopped = true;
      await tail;
      await reconciliation;
      await Promise.all([...subscribed].map((threadId) => host.messaging.unsubscribe({ threadId })));
      subscribed.clear();
    },
  };
}
