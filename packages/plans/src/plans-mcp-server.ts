import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ModuleActionCallOptions } from '@clowder-ai/plugin-sdk';
import { z } from 'zod';

export const PLANS_ACTION_METHODS = {
  note: 'plans.mcp.note',
  list: 'plans.mcp.list',
  set: 'plans.mcp.set',
  start: 'plans.mcp.start',
} as const;

export interface PlansMcpClient {
  invoke(method: string, input: unknown, call?: ModuleActionCallOptions): Promise<unknown>;
}

const dispatchSchema = z.object({
  mode: z.enum(['new', 'existing']).describe('新建对话，或在已有对话继续'),
  threadId: z.string().min(1).optional().describe('existing 时的承接对话编号'),
  projectPath: z.string().min(1).optional().describe('new 时关联的工作区路径'),
  member: z.string().min(1).optional().describe('承接成员 ID 或句柄'),
});

const docSourceSchema = z.object({
  resource: z.string().min(1).describe('文档资源路径或链接'),
  section: z.string().min(1).optional().describe('章节标题或定位文字'),
});

const acceptanceItemSchema = z.object({
  id: z.string().min(1).optional().describe('已有验收项编号（acc_…），带上可保留未改动项的通过状态'),
  entry: z.string().min(1).describe('验收入口（页面、命令或对话）'),
  action: z.string().min(1).describe('执行动作'),
  result: z.string().min(1).describe('预期可观察结果'),
  by: z.enum(['self', 'member', 'owner']).describe('self 自验 / member 他人验 / owner 机主验'),
});

const acceptanceCheckSchema = z.object({
  id: z.string().min(1).describe('验收项编号（acc_…）'),
  state: z.enum(['pending', 'passed', 'failed']).describe('验收结果状态'),
  evidence: z.array(z.string()).optional().describe('追加的验收证据链接或文件路径'),
  note: z.string().optional().describe('一句话验收说明'),
});

const waitingSchema = z.object({
  on: z.string().min(1).describe('在等的成员 ID、句柄或机主'),
  why: z.string().min(1).describe('在等什么，一句话'),
  until: z.string().optional().describe('预期恢复时间（ISO 日期时间）'),
});

const planNoteShape = {
  title: z.string().min(1).describe('一句话：要做的是什么'),
  state: z.enum(['later', 'doing']).optional().describe('默认 later，当轮开工传 doing'),
  threadId: z.string().min(1).optional().describe('归属对话编号，省略取当前对话'),
  at: z.string().min(1).optional().describe('开工时的承接对话编号'),
  message: z.string().min(1).optional().describe('出处消息编号，省略取当前触发消息'),
  doc: docSourceSchema.optional().describe('文档出处'),
  description: z.string().optional().describe('目标、交付内容和已知条件'),
  trigger: z.string().optional().describe('触发条件'),
  when: z.string().optional().describe('计划时间（ISO 日期时间）'),
  dependencies: z.string().optional().describe('依赖事项或规划编号说明'),
  prerequisites: z.array(z.string()).optional().describe('前置规划编号列表'),
  suspended: z.boolean().optional().describe('是否暂时挂起'),
  resumeAt: z.string().optional().describe('暂挂后的自动恢复时间（ISO 日期时间）'),
  dispatch: dispatchSchema.optional().describe('预设执行安排'),
  acceptance: z.array(acceptanceItemSchema).optional().describe('部署或复核验收项列表'),
  statement: z.string().optional().describe('验收说明文件地址'),
  assignee: z.string().optional().describe('跟进成员 ID 或句柄'),
};

const planListShape = {
  closed: z.boolean().optional().describe('true 时包含做完和不做了的规划'),
  state: z.enum(['later', 'doing', 'done', 'dropped']).optional().describe('按状态筛选'),
  threadId: z.string().min(1).optional().describe('只看归属或承接于该对话的规划'),
  projectPath: z.string().min(1).optional().describe('只看指定工作区路径的规划'),
  query: z.string().optional().describe('按标题、描述或编号关键字过滤'),
};

const planSetShape = {
  id: z.string().min(1).describe('规划编号（plan_…）'),
  title: z.string().min(1).optional().describe('修改规划标题'),
  state: z.enum(['later', 'doing', 'done', 'dropped']).optional().describe('更新状态'),
  at: z.string().optional().describe('指定承接对话编号'),
  threadId: z.string().min(1).optional().describe('挪动归属对话编号'),
  message: z.string().optional().describe('订正出处消息编号'),
  doc: docSourceSchema.nullable().optional().describe('订正或清空文档出处'),
  description: z.string().optional().describe('更新说明'),
  trigger: z.string().optional().describe('更新触发条件'),
  when: z.string().optional().describe('更新计划时间（ISO 日期时间，空字符串清空）'),
  dependencies: z.string().optional().describe('更新依赖说明'),
  prerequisites: z.array(z.string()).optional().describe('替换前置规划编号列表（空数组清除）'),
  suspended: z.boolean().optional().describe('是否暂时挂起'),
  resumeAt: z.string().optional().describe('暂挂自动恢复时间（ISO 日期时间，空字符串清空）'),
  pinned: z.boolean().optional().describe('是否置顶'),
  dispatch: dispatchSchema.nullable().optional().describe('设置或清空执行安排'),
  waiting: waitingSchema.nullable().optional().describe('声明当前卡点，传 null 清除'),
  acceptance: z.array(acceptanceItemSchema).nullable().optional().describe('整组重设验收项，传 null 清空'),
  check: acceptanceCheckSchema.optional().describe('记录单个验收项的结果'),
  statement: z.string().optional().describe('验收说明文件地址（空字符串清空）'),
  member: z.string().optional().describe('转派跟进成员'),
  where: z.string().optional().describe('结项或放弃回执消息编号'),
  why: z.string().optional().describe('变更原因（标记 dropped 时必填）'),
};

const planStartShape = {
  id: z.string().min(1).describe('规划编号（plan_…）'),
  threadId: z.string().min(1).optional().describe('交办到指定已有对话'),
  title: z.string().min(1).optional().describe('新开对话时的标题，省略沿用规划标题'),
  member: z.string().min(1).optional().describe('指定承接成员，覆盖预设安排'),
  projectPath: z.string().min(1).optional().describe('新开对话关联的工作区路径'),
  note: z.string().optional().describe('随交办附带的补充说明'),
};

/**
 * Shared MCP server factory (`sharedFactory` in `plugin.yaml`).
 * Pure factory with zero process-global side effects; each client instance is isolated.
 */
export function createPlansMcpServer(client: PlansMcpClient): McpServer {
  const server = new McpServer({ name: 'clowder-plans', version: '0.1.0' });

  const wrap =
    (method: string) =>
    async (input: unknown, extra?: unknown) => {
      const extraRecord =
        extra && typeof extra === 'object'
          ? (extra as { readonly _meta?: unknown; readonly signal?: unknown })
          : undefined;
      const signal = extraRecord?.signal instanceof AbortSignal ? extraRecord.signal : undefined;
      const callOptions: ModuleActionCallOptions = {
        ...(extraRecord && '_meta' in extraRecord && extraRecord._meta !== undefined
          ? { _meta: extraRecord._meta }
          : {}),
        ...(signal ? { signal } : {}),
      };
      try {
        const result = await client.invoke(method, input, callOptions);
        const isError =
          result !== null &&
          typeof result === 'object' &&
          'status' in result &&
          typeof (result as { status?: unknown }).status === 'number' &&
          (result as { status: number }).status >= 400;
        return {
          ...(isError ? { isError: true } : {}),
          content: [{ type: 'text' as const, text: JSON.stringify(result) }],
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: error instanceof Error ? error.message : 'Plans tool execution failed',
            },
          ],
        };
      }
    };

  server.tool(
    'plan_note',
    '记一条规划，记录延后事项或当轮接下的改动请求；当轮直接开工可传 state: "doing"。纯问答、闲聊或临时排查不记。',
    planNoteShape,
    wrap(PLANS_ACTION_METHODS.note),
  );

  server.tool(
    'plan_list',
    '查看规划列表：每条规划的编号、标题、状态、归属/承接对话、前置依赖、卡点与验收进度。默认仅返回未了结规划。',
    planListShape,
    wrap(PLANS_ACTION_METHODS.list),
  );

  server.tool(
    'plan_set',
    '修改规划状态或元信息：声明/清除卡点 waiting、设置验收项 acceptance、记录验收结果 check、更新前置依赖、暂挂恢复或附回执结项/放弃。',
    planSetShape,
    wrap(PLANS_ACTION_METHODS.set),
  );

  server.tool(
    'plan_start',
    '开始执行一条记着且未暂挂的规划：按预设执行安排或指定对话与成员发出交办消息并切换为 doing。',
    planStartShape,
    wrap(PLANS_ACTION_METHODS.start),
  );

  return server;
}
