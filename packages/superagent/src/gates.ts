import { artifacts } from './artifacts.js';
import type { SuperagentHost } from './runtime.js';
import type { Preferences } from './state.js';
import { themeBoard } from './themes.js';

type Goal = NonNullable<Awaited<ReturnType<typeof themeBoard>>['themes'][number]['goal']>;

export async function assertGoalStages(host: SuperagentHost, themeId: string, goal: Goal) {
  const current = goal.stages.findIndex((stage) => stage.id === goal.currentStageId);
  const linked = (await artifacts(host)).filter((item) => item.themeId === themeId);
  for (const [index, stage] of goal.stages.entries()) {
    if (index < current && stage.status !== 'completed') throw new Error(`先完成阶段「${stage.title}」。`);
    if (stage.status !== 'completed') continue;
    const evidence = linked.filter((item) => item.stageId === stage.id);
    if (evidence.some((item) => item.reviewKind && item.reviewStatus !== 'approved')) {
      throw new Error(`阶段「${stage.title}」仍有未通过的作品审阅。`);
    }
    if (stage.checks?.some((check) => !evidence.some((item) => item.checkId === check.id && (
      check.kind === 'evidence' ? item.format === 'receipt' && item.sourceRef.startsWith('message:')
        : item.reviewStatus === 'approved'
    )))) throw new Error(`阶段「${stage.title}」仍缺当前版本的检查证据。`);
  }
}

export async function assertSourceGoalStages(host: SuperagentHost, pref: Preferences, threadId: string) {
  if (!pref.threadIds.includes(threadId)) return;
  const board = await themeBoard(host, pref);
  const thread = board.threads.find((row) => row.id === threadId);
  const theme = board.themes.find((row) => row.id === thread?.themeId);
  if (theme?.goal) await assertGoalStages(host, theme.id, theme.goal);
}
