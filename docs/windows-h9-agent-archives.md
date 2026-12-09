# 构建和核对随包内置的 Agent 插件

从配对插件源码提交构建七个安装归档。使用 Node.js 24、npm 11、pnpm 9 和 tar。在插件仓根目录执行：

```powershell
pnpm --filter @clowder-ai/plugins-workspace --filter @clowder-ai/agent-claude-code install --frozen-lockfile --ignore-scripts
node --test scripts/agent-adapter-packages.test.mjs
pnpm --filter './packages/agent-*' test
npm run pack:h9-agents -- <归档目录>
```

归档目录包含七个 `.tgz` 与 `agent-archives.json`。回执包含归档大小、SHA-256、SHA-512 SRI、解包内容摘要、插件清单和适配声明。配对 Host 用同一份归档生成内置索引，经标准插件管理器提供离线安装、启停与升级。

| 插件 | 声明的成员载体 |
| --- | --- |
| `official.agent-agy` | CLI、ACP |
| `official.agent-claude-code` | CLI、SDK |
| `official.agent-codex` | CLI、App Server |
| `official.agent-dsh` | ACP（Desktop 与独立启动） |
| `official.agent-kimi` | CLI、ACP |
| `official.agent-opencode` | CLI、ACP |
| `official.agent-a2a` | 远端 HTTP A2A |

每包根目录的 `agent-adapter-v2.json` 声明贡献 ID、客户端、载体和操作。Worker 使用 `<贡献 ID>.<操作名>` 暴露相应入口。三条已部署候选的角色引用由声明的 `legacyRefs` 映射到原贡献 ID 对应的官方包。Claude 归档包含由固定 SDK 和 esbuild 构建的入口及 SDK 许可证。正式客户端和授权由对应 Host 提供。

这些归档供应配对 Host 的安装包。公开发布经独立的[发布流程](npm-publication.md)验收。
