# Claude Code Agent 接入插件

[English](README.en.md)

当前候选通过 Agent Adapter v1 契约运行 Claude Code print 模式。Host 提供版本检测、私有身份文件及受控原生进程。用户提示经 stdin 传入，插件输出原生会话标识、文本、回合结果和用量。

此承载关闭工具和 MCP。SDK、交互承载、登录、模型发现和额度各有独立的产品验收要求。

此版本供配套 Host 审查，官方目录尚未开放安装。目录开放后，从「设置 → 插件」安装并启用，再在成员设置中选择该客户端。停用后可在同一插件条目重新启用。
