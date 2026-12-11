# 规划工作台（`@clowder-ai/plans`）

[English](README.en.md)

Clowder AI 官方规划插件（`official.plans`），以独立可插拔插件形态承接新版 Mission Hub 能力：

- **全链路规划追踪**：统一编号串起来源对话/消息、目标说明、状态流转（`later / doing / done / dropped`）、挂起与到点自动恢复（`suspended / resumeAt`）、前置依赖与环检测、等待卡点（`waiting`）和验收清单（`self / member / owner`）。
- **纯声明 PDL 控制台**：通过 `console/pdl.yaml` 挂载三处原生入口——左侧导航全页主看板（`nav.cafe` → `shell`）、对话右侧工具栏（`panel.tools`）与消息快捷登记按钮（`chat.message.actions`）。
- **Agent MCP 四件套**：提供 `plan_note`、`plan_list`、`plan_set`、`plan_start`（同时支持 `sharedFactory` 与 `stdio`）。
- **定时调度**：按分钟巡检 `resumeAt` 自动恢复、前置解锁自动开工与轻量停滞提醒。
- **旧 Backlog 一次性导入桥**：幂等导入旧版 Mission Hub / Backlog JSON 数据（含历史 `projectId` 条目），保留原 `backlogItemId` 去重与映射轨迹。
