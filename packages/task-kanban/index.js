const HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };

function taskSourcePath(task, thread) {
  if (!thread) return null;
  const sources = task.entrustedWork?.admission.sourceRefs.filter((ref) => ref.startsWith('message:')) ?? [];
  const sourceMessageId = task.sourceMessageId ||
    (sources.length === 1 ? sources[0].slice('message:'.length) : undefined);
  const query = sourceMessageId ? '?' + new URLSearchParams({ message: sourceMessageId }) : '';
  return '/thread/' + encodeURIComponent(thread.id) + query;
}

export default {
  create() {
    return {
      start(host) {
        async function assertOwnerRequest(context) {
          if (context?.kind !== 'owner-http-request' || context.pluginInstanceId !== host.pluginInstanceId) {
            throw new Error('任务看板需要当前安装的所有者会话');
          }
          await context.assertCurrent();
        }

        return {
          actions: {
            async 'task-kanban.read'(_input, _native, context) {
              await assertOwnerRequest(context);
              const tasks = await host.tasks.list({});
              const threadIds = [...new Set(tasks.map((task) => task.threadId))];
              const threadPages = [];
              for (let index = 0; index < threadIds.length; index += 5000) {
                threadPages.push(await host.threads.list({ threadIds: threadIds.slice(index, index + 5000) }));
              }
              const threads = new Map(threadPages.flat().map((thread) => [thread.id, thread]));
              const members = host.members && tasks.some((task) => task.ownerCatId) ? await host.members.list() : [];
              const owners = new Map(members.map((member) => [member.catId, member.displayName]));
              const items = tasks.map((task) => {
                const thread = threads.get(task.threadId);
                const work = task.entrustedWork;
                const state = work?.closure.state;
                return {
                  id: task.id,
                  kind: task.kind,
                  title: task.title,
                  status: task.status,
                  threadId: task.threadId,
                  threadTitle: thread?.title ?? null,
                  projectPath: thread?.projectRef,
                  ownerCatId: task.ownerCatId,
                  ownerName: owners.get(task.ownerCatId) ?? task.ownerCatId,
                  createdAt: task.createdAt,
                  updatedAt: task.updatedAt,
                  note: task.why,
                  hasSourceThread: !!thread,
                  endState: task.status === 'done' && (state === 'cancelled' || state === 'abandoned') ? state : undefined,
                };
              });
              await context.assertCurrent();
              return { status: 200, headers: HEADERS, body: JSON.stringify({ asOf: Date.now(), items }) };
            },
            async 'task-kanban.detail'(input, _native, context) {
              await assertOwnerRequest(context);
              const id = input?.request?.query?.id;
              if (typeof id !== 'string' || !id || id.length > 500 || id.trim() !== id) {
                return { status: 400, headers: HEADERS, body: JSON.stringify({ error: '任务标识无效' }) };
              }
              const task = await host.tasks.get({ id });
              if (!task) {
                return { status: 404, headers: HEADERS, body: JSON.stringify({ error: '任务不可用' }) };
              }
              const thread = await host.threads.get(task.threadId);
              const progress = task.entrustedWork?.progress;
              const detail = {
                id: task.id,
                background: task.why || null,
                solution: null,
                progress: progress?.summary ?? null,
                blocker: progress?.blockerReason ?? null,
                nextStep: progress?.nextStep ?? null,
                progressSourceRef: progress?.sourceRef ?? null,
                sourcePath: taskSourcePath(task, thread),
              };
              await context.assertCurrent();
              return { status: 200, headers: HEADERS, body: JSON.stringify(detail) };
            },
          },
          stop() {},
        };
      },
    };
  },
};
