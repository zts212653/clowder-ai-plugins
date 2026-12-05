# DeepSeek Harness 接入插件

[English](README.en.md)

插件为 DSH 提供原生 system 身份补丁，把 ACP 会话事件和回合结果投影给 Host，并提供按供应商区分的模型目录。Host 授权工作目录与可执行文件，管理私有补丁和 ACP 进程。续聊需要经校验的原生 ID。

已保存的 ACP 路由可用模型名和供应商区分，同名模型仍保留各自的完整 ID。已移出目录的历史模型继续显示，直到成员主动换选。

已保存的独立 DSH CLI 成员由配套 Host 校验已安装的 `@deepseek-ai/dsh` 0.2.1-rc.2 启动器和 ACP profile，并在 Windows、macOS 或 Linux 上复用同一原生会话。Host 保持当前回合的 MCP 配置和工具审批权限。Windows Desktop 使用独立的原生身份补丁与进程授权。


在配对 Host 的「设置 → 插件」管理此内置插件。在成员设置中选择对应客户端和载体。
