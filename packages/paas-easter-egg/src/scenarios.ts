import { CampaignError } from './types.js';

const scenarios: { id: string; title: string; description: string; feature?: string }[] = [
  {"id":"01","title":"RSI 自动提升算子性能","description":"基于基准测试与精度门禁多轮迭代优化核心算子吞吐","feature":"F311"},
  {"id":"02","title":"跨模型 Review 一个真实 PR","description":"写与审强制不同模型家族，独立把关变更质量与安全边界","feature":"F031"},
  {"id":"03","title":"共创可运行的 HTML 交互原型","description":"在 Workspace 实时预览并多轮对话打磨页面，带着 Demo 上台","feature":"F309"},
  {"id":"04","title":"CodeAgent 会话多模型无缝续接","description":"接管内网 CodeAgent 本地会话，跨模型接力不中断","feature":"F318"},
  {"id":"05","title":"专家辩论 + /vote 裁决架构选型","description":"多猫各自独立推演后再投票，你的主意也作为一票计入"},
  {"id":"06","title":"把部门 SOP 沉淀为自定义 Skill","description":"按需加载规范而非硬塞进超长系统提示词","feature":"F038"},
  {"id":"07","title":"定时任务 + 仓库事件夜间自动值守","description":"自动巡检构建、修单测并推送同步分支"},
  {"id":"08","title":"用共享记忆库沉淀复杂排障经验","description":"让新对话主动避开历史踩坑，跨会话保留教训","feature":"F321"},
  {"id":"09","title":"大需求一键拆成多条并行对话","description":"通过新对话提议把复杂需求拆线并行推进","feature":"F331"},
  {"id":"10","title":"多选消息导出复盘长图或转发接力","description":"挑选精华对话一键打包分享或转交另一只猫","feature":"F294"},
  {"id":"11","title":"给长耗时构建/压测挂一只守望猫","description":"条件达成自动精准唤醒，不用死盯终端","feature":"F335"},
  {"id":"12","title":"接入内网或自建 MCP 工具扩展能力","description":"多模型共用同一套内部工具与回调桥","feature":"F286"},
  {"id":"13","title":"用计划看板梳理任务前置依赖","description":"人定标准与验收，猫按依赖接力执行","feature":"F250"},
  {"id":"14","title":"跑通设计→开发→测试五元组 A2A 传球","description":"结构化交接背景、权衡与下一步动作","feature":"F002"},
  {"id":"15","title":"用 QC Loop 给核心模块补齐边界测试","description":"自动循环验证并收口回归用例缺口","feature":"F253"},
  {"id":"16","title":"用分析到结果闭环定位一次性能瓶颈","description":"从根因定位到压测验证形成可信证据链","feature":"F313"},
  {"id":"17","title":"体验共同体频道多人多猫协同讨论","description":"多人与多猫同场协作并直接把讨论转为任务","feature":"F290"},
  {"id":"18","title":"用桌面伴随猫边看日志边随手呼出协作","description":"不切窗口随时就地问询与联调","feature":"F317"},
  {"id":"19","title":"借助调用轨迹审计重构高耦合旧模块","description":"透明回溯每步工具调用与决策依据","feature":"F299"},
  {"id":"20","title":"按任务复杂度精细调配思考档位与预算","description":"高难度攻坚开深思考，日常事务快跑省时","feature":"F262"},
];

export function scenarioBatch(value: unknown = 1) {
  const batchSize = 4;
  const totalBatches = scenarios.length / batchSize;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > totalBatches) {
    throw new CampaignError(400, '场景批次须为 1 至 5。');
  }
  return {
    batch: value, totalBatches, nextBatch: value % totalBatches + 1,
    note: '选做不限题，也欢迎解决你手头任意真实开发任务。',
    items: scenarios.slice((value - 1) * batchSize, value * batchSize),
  };
}
