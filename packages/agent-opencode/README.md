# OpenCode Agent 插件

使用运行 Clowder AI 的电脑上已安装并登录的 OpenCode。安装插件并启用后，在成员设置的「使用工具」中选择 OpenCode，再保存角色。对话中可直接向该角色发送消息。

默认命令为 `opencode acp`。需要指定可执行文件路径时，在插件的「OpenCode 连接」中保存覆盖。项目目录、角色身份、获准的 Clowder MCP 服务及 ACP 进程生命周期由 Host 提供。OpenCode 继续使用本机的账号和模型配置。

声明引用为 `plugin:official.agent-opencode/opencode`，需要支持声明式 ACP Provider 的 Host。保留原生历史的前提是 OpenCode 在现有配置和同一项目目录下能读到对应会话。存量成员绑定的迁移由 Host 执行。
