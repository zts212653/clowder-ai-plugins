# 规划工作台（`@clowder-ai/plans`）

[English](README.en.md)

Clowder AI 官方规划插件（`official.plans`），以独立可插拔插件形态承接新版 Mission Hub 能力：

- **全链路规划追踪**：统一编号串起来源对话/消息、目标说明、纯净四状态（`later / doing / done / dropped`）与三角色解耦（`createdBy / assignee / handler`）、前置依赖与环检测、版本化交接等待（`waiting.seq`）和验收清单（`self / member / owner`）。
- **纯声明 PDL 控制台**：通过 `console/pdl.yaml` 挂载三处原生入口——左侧导航 3 页签互斥分组主看板（`nav.cafe` → `shell`）、对话右侧工具栏（`panel.tools`）与消息快捷登记按钮（`chat.message.actions`）。
- **Agent MCP 四件套**：提供 `plan_note`、`plan_list`、`plan_set`、`plan_start`（同时支持 `sharedFactory` 与 `stdio`）。
- **定时调度与巡检升级**：按分钟巡检前置与计划时间就绪自动开工，以及 4 档升级链（`handler → assignee → createdBy → 机主`）与持久化巡检状态。
- **旧 Backlog 一次性导入桥**：幂等导入旧版 Mission Hub / Backlog JSON 数据（含历史 `projectId` 条目），保留原 `backlogItemId` 去重与映射轨迹。
