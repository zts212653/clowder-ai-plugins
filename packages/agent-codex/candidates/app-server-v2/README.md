# Codex App Server V2 候选

Host 通过 `nativeRuntime.openProcess` 启动并持有本机 `codex app-server` 进程。候选通过 JSON-RPC 使用原生线程 ID 首聊或续接，按线程与回合过滤通知，并把 Stop 转为原生 `turn/interrupt`。

在本目录运行 `npm test` 验证协议。`npm pack` 生成使用独立本地插件 ID 的候选归档。现有 Codex exec 插件有自己的归档。

首聊和续接要求只读沙盒，审批策略设为 `never`。原生工具审批和其他服务端请求返回明确的 JSON-RPC 错误。OAuth、工具交互与旧 exec 会话兼容仍需在产品接线后验收。

0.1.0-alpha.2 通过可选 V2 `input` 操作向同一原生回合追加消息。原生确认与已读回执分开。结果无法确认时保留本次发送，相同递送 ID 不重发。需要支持该操作的 Host。

0.1.0-alpha.5 在 Host 批准的 Codex App Server 0.173.0 中冷续接时，通过当前回合应用 Host 角色指令。已有对话和原生线程 ID 保留。原生压缩后的指令行为仍待验收。
