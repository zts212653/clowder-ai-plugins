const HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };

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
                const sources = work?.admission.sourceRefs.filter((ref) => ref.startsWith('message:')) ?? [];
                const sourceMessageId = task.sourceMessageId ||
                  (sources.length === 1 ? sources[0].slice('message:'.length) : undefined);
                const messageQuery = sourceMessageId ? '?' + new URLSearchParams({ message: sourceMessageId }) : '';
                const sourcePath = thread ? '/thread/' + encodeURIComponent(thread.id) + messageQuery : null;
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
                  note: work?.progress?.summary || task.why,
                  blockerReason: task.status === 'blocked' ? work?.progress?.blockerReason : undefined,
                  sourcePath,
                  endState: task.status === 'done' && (state === 'cancelled' || state === 'abandoned') ? state : undefined,
                };
              });
              await context.assertCurrent();
              return { status: 200, headers: HEADERS, body: JSON.stringify({ asOf: Date.now(), items }) };
            },
            async 'task-kanban.refresh'(_input, _native, context) {
              await assertOwnerRequest(context);
              // The Host re-reads projected sources after a plugin action with a POST request.
              return { status: 200, headers: HEADERS, body: '{}' };
            },
          },
          stop() {},
        };
      },
    };
  },
};
