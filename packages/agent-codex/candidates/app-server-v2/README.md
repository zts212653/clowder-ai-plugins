# Codex App Server V2 候选

Host 通过 `nativeRuntime.openProcess` 启动并持有本机 `codex app-server` 进程。候选通过 JSON-RPC 使用原生线程 ID 首聊或续接，按线程与回合过滤通知，并把 Stop 转为原生 `turn/interrupt`。

在本目录运行 `npm test` 验证协议。`npm pack` 生成使用独立本地插件 ID 的候选归档。现有 Codex exec 插件有自己的归档。

首聊和续接要求只读沙盒，审批策略设为 `never`。原生工具审批和其他服务端请求返回明确的 JSON-RPC 错误。OAuth、工具交互、追加消息与旧 exec 会话兼容仍需在产品接线后验收。
