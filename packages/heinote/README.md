# 小黑笔记

简体中文 · [English](README.en.md)

在 Clowder 工作台打开小黑笔记原生页面，并通过 `heinote_invoke` 搜索、读取和编辑笔记。

## 安装与配置

1. 在支持全屏视图浮动工具条的 Clowder 宿主中安装此插件。该能力随 [宿主 PR #298](https://github.com/mindfn/clowder-ai/pull/298) 提供。
2. 在小黑笔记的账号设置创建 Agent 令牌。要在工作台打开页面，请启用「允许嵌入」。要使用 MCP 写入，请选择读写权限。
3. 在插件设置保存令牌并启用，从工作台的工具列表打开「小黑笔记」。

`heinote_invoke` 使用已配置的令牌转发页面、搜索和数据库的 JSON 请求。二进制附件可通过小黑笔记 CLI 处理。 [小黑笔记 Agent API](https://heinote.shrc.babelgo.cn/api/v1/agent-api.md)
