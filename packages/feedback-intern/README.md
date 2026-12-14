# CodeHub 问题反馈

[English](README.en.md)

在侧栏选择 **CodeHub 问题反馈**，可整理问题单或建议单，并在新标签页手动提交。这个入口和原有的“问题反馈”可以同时使用。插件 ID 为 `official.feedback-intern`。

## 提交建议单

1. 选择“建议单”或“问题单”，填写标题、正文，点击“保存草稿”。
2. 点击“预览报告”，检查脱敏结果。需要时返回编辑。请勿填写账号凭据、内部标识和业务数据。
3. 点击“打开 CodeHub 新建页”。新标签页只会请求配置的新建地址，链接中不附带报告内容。若浏览器阻止弹窗，可点击“复制新建页链接”再自行打开。
4. 按需复制标题、正文或完整报告，在 CodeHub 页面粘贴、检查并提交。插件不会自动创建建议单，也不会在打开新标签页时改写剪贴板。

可选的成员分析会先在本地处理文本。所选成员可能使用云端模型，请先检查待发送的材料。插件不收集截图。没有可用成员时仍可保存草稿并手动提交。

## 配置

| 字段 | 默认值 |
| --- | --- |
| `project` | `innersource/clowder-ai_G/clowder-ai` |
| `issueCreateUrl` | `https://open.codehub.huawei.com/innersource/clowder-ai_G/clowder-ai/issues/new` |

新建页须使用 HTTPS，路径应与项目匹配并以 `/issues/new` 结尾，且不含认证信息、查询参数或片段。文本过滤仅保留已配置来源的 HTTPS 链接路径。请在提交前复核脱敏结果。

## 开发验证

在工作区根目录运行 `pnpm --filter @clowder-ai/feedback-intern test`。构建时复用 `packages/feedback` 的分析、证据采集与报告解析代码。宿主需要支持插件在用户点击时调用 `bridge.openUrl`。
