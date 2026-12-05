# DeepSeek Harness Desktop 接入插件

[English](README.en.md)

插件为 DSH 提供原生 system 身份补丁，并把 ACP 会话事件和回合结果转换为 Agent Adapter v1 数据。Host 授权工作目录和可执行文件，生成私有补丁并管理 ACP 进程。续聊需要经过校验的原生会话标识。此插件明确不支持额度查询。

当前候选使用隔离 Desktop 和回环模型验证。默认启动授权、成员登录、工具审批及桌面引导仍需产品验收。

此版本供配套 Host 审查，官方目录尚未开放安装。目录开放后，从「设置 → 插件」安装并启用，再在成员设置中选择该客户端。停用后可在同一插件条目重新启用。

已保存的 ACP 路由可用模型名和供应商区分，同名模型仍保留各自的完整 ID。已移出目录的历史模型继续显示，直到成员主动换选。

已保存的独立 DSH CLI 成员由配套 Host 校验已安装的 `@deepseek-ai/dsh` 0.2.1-rc.2 启动器和 ACP profile，并在 Windows、macOS 或 Linux 上复用同一原生会话。Host 保持当前回合的 MCP 配置和工具审批权限。Windows Desktop 使用独立的原生身份补丁与进程授权。
