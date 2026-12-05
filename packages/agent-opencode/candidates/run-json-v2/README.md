# OpenCode Run JSON V2 候选

此候选通过 Host 的 `nativeRuntime.openProcess` 运行 `opencode run --standalone --format json --auto -- <prompt>`。包规划参数和解析原生事件，Host 授权已选角色、账号、工作目录及子进程。V2 目前投影文本、会话身份、工具开始和用量。

在本目录运行 `npm test`，随后可用 `npm pack` 生成独立本地插件归档。现有 OpenCode ACP 包保持原入口。

接入正式角色前，Host 仍需为严格续接预检原生会话和工作区、绑定 Windows Job，并验证旧 CLI 的工具审批、受管账号与回合恢复行为。α2 为已授权的 standalone 执行生成最终参数，显式传递现有的 `--auto`。包不负责启动探测、设置原生权限或读取本机账号。
