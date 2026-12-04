# Claude Code SDK V2 候选

这个独立候选使用 Claude Agent SDK `0.3.285` 的 `spawnClaudeCodeProcess`，由 Host 通过 `nativeRuntime.openProcess` 启动并持有实际进程。退出状态由 `process.exit` 的单条异步流传回。SDK 回合禁用工具、MCP 和用户设置来源。Host 为真实 Claude Code 子进程准备环境时需要设置 `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1`，供收尾确认使用。

在本目录准备 `package.json` 锁定的构建依赖，然后运行 `npm --cache .npm-cache run pack:local`。如依赖已在其他本地工位，设置 `CLOWDER_CLAUDE_SDK_BUILD_ENTRY` 指向 SDK 的 `sdk.mjs`，以及 `CLOWDER_CLAUDE_SDK_ESBUILD_ENTRY` 指向 esbuild 的 `lib/main.js`。构建会核对两者版本。归档包含打包入口和 SDK 原许可说明，安装时无需获取 npm 依赖或 SDK 随附的原生 CLI。

在本目录运行 `npm test`。`CLOWDER_CLAUDE_SDK_TEST_FIXTURE` 指向 Host 仓库的 `packages/api/test/fixtures/fake-claude-sdk-external.cjs`。用 `CLOWDER_CLAUDE_SDK_TEST_ENTRY` 指向本地 SDK 可测试源码。用 `CLOWDER_CLAUDE_SDK_TEST_BUNDLE` 指向解包后的 `dist/entrypoint.mjs` 可测试实际归档。

夹具验证 SDK 握手、首轮文本与用量、`--resume=<ID>`、错误 ID 拒绝、取消和子进程退出。夹具不会持久化原生历史。正式切换还需验收旧历史、账号、权限、工具和后台调用。候选使用独立的本地插件 ID，现有 print 插件可继续单独打包。

0.1.0-alpha.3 支持同一 SDK 查询的文本追加和原生已读回执。使用相同递送 ID 会复用原接收结果。终态保留已发生的失败，并累计查询内所有结果的用量。

0.1.0-alpha.4 支持在同一 SDK 查询内先打断、再补发。只有已请求打断的原生输入与后续补发成功都得到确认，才把预期打断计入已完成；真实失败仍保留。

0.1.0-alpha.5 增加只读模型目录操作。Host 为查询单独授权原生进程，候选包通过 SDK 获取模型列表，并独立读取用户、项目和本地配置的模型及档位默认值。原生 CLI 初始化失败时仍可返回配置结果。

0.1.0-alpha.6 adds an opt-in native Read test mode using the CLI default permission mode. The Host must approve the exact installer digest, owner, role, account revision, project and working directory. The default continues the tool-free SDK path. Windows native Read approval and path behavior must be verified before production use.

原生模型目录仅使用 Host 审批的一次性 CLI 能力查询。目录不会读取用户或项目的 Claude settings。使用托管账号的模型继续由账号配置提供。
