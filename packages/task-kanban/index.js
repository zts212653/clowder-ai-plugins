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
              const items = tasks.flatMap((task) => {
                const thread = threads.get(task.threadId);
                if (!thread) return [];
                const sourceRef = task.entrustedWork?.admission.sourceRefs.find((ref) => ref.startsWith('message:'));
                const sourceMessageId = sourceRef?.slice('message:'.length);
                const sourcePath = new URL(thread.deepLinkUrl);
                if (sourceMessageId) sourcePath.searchParams.set('message', sourceMessageId);
                return [{
                  id: task.id,
                  kind: task.kind,
                  title: task.title,
                  status: task.status,
                  threadId: thread.id,
                  threadTitle: thread.title,
                  projectPath: thread.projectRef,
                  ownerCatId: task.ownerCatId,
                  ownerName: owners.get(task.ownerCatId) ?? task.ownerCatId,
                  createdAt: task.createdAt,
                  updatedAt: task.updatedAt,
                  note: task.why,
                  sourceMessageId,
                  sourcePath: sourcePath.pathname + sourcePath.search,
                  endState: task.entrustedWork?.closure.state,
                }];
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
