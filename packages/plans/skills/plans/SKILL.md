---
name: plans
description: 在对话中登记延后事项与当轮接下的改动请求，沿同一规划编号跟踪前置依赖、卡点、验收项与结项回执。
---

# 规划工作台协作约定

在以下场景中使用 `plans` MCP 工具（`plan_note`、`plan_list`、`plan_set`、`plan_start`）：

1. **何时登记（`plan_note`）**：
   - 延后要做的事（默认 `state: "later"`）；
   - 对话中提出并当轮接下的代码、界面、配置或文档改动（可传 `state: "doing"` 直接开工）。
   - 纯问答、闲聊、临时排查、已知限制、明确不做或单轮等人回复的问题不登记。
2. **沿同一编号跟进**：
   - 交办时优先调用 `plan_start` 按执行安排或指定承接对话交办；
   - 遇到外部或成员阻塞时用 `plan_set` 的 `waiting` 声明在等谁、等什么；解除阻塞后清空 `waiting`；
   - 有前置依赖时通过 `prerequisites` 指定前置规划编号（系统会自动做环检测与就绪判断）。
3. **验收与结项（`plan_set`）**：
   - 需要部署/复核验收的事项用 `acceptance` 列出验收项（`self` / `member` / `owner`），通过 `check` 逐项记录结果与证据；
   - `owner` 验收项仅机主可记通过；`member` 验收项需由跟进成员以外的成员或机主复核；
   - 所有验收项满足后，用 `plan_set({ id, state: "done", where })` 附结项回执消息编号收口。
