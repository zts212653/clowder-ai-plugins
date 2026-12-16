# 记忆插件

Clowder AI 的官方记忆插件。它接管记忆业务规则、存储与后台处理，宿主负责身份、授权、canonical 原文和物理存储根。

记忆 v1 的线上契约在独立包 `@clowder-ai/plugin-memory-contract` 里，只含 DTO、校验和解释。它与 F202 的 `plugin-contract`、SDK 版本各自独立，不要求同步升版。

[English](README.en.md)

## 运行环境

宿主使用 Node.js 24 或 25 加载记忆插件，对应的原生模块 ABI 为 137 和 141。同一发行包内含 Windows x64、使用 glibc 的 Linux x64 和 arm64，以及 macOS x64 和 arm64 的 SQLite 与 vec0。每个架构有独立的向量扩展，安装时无需编译原生模块。

## 这个插件管什么

- **线程 KV**：沿用旧 Redis hash 的记录形状、50 键上限、新键才驱逐最旧，以及持久（TTL=0）语义。
- **记忆业务**：检索、融合、降级、筛选、分页，以及 matter / person / profile / taste 的写入规则与回执。
- **后台处理**：索引、重建、embedding 生命周期和记忆任务的 cursor。

插件通过 `console/pdl.yaml` 声明工作台、六条命令和聊天卡片。`integration/` 中的 HTTP 和 MCP 适配模块随包构建。宿主负责请求身份、原文授权和通用审批。插件在自己的数据目录内打开私有 SQLite。

此版本供配套审核。宿主需要支持插件声明的页面和命令，并验证适配模块。旧宿主或仅安装归档均不能完成切换。请在正式目录更新前保留现有版本。

## 协议

`memory.describe` 无业务参数，返回 `{protocolMajor: 1, operations: string[], storageFormat: 1}`。宿主在加载 actions 之后、宣告 healthy 之前调用它，做一次准入校验；每次安装、换包、重启和手动启用都重新校验。

`memory.dispatch` 接收 `{operation, input}`。插件在边界处把操作类型和 JSON 一次性解析成类型化 DTO，之后的分支只处理已校验的输入。

当前已落地第一批真实消费者：`kv.put` / `kv.get` / `kv.list` / `kv.delete`。

## 线程 KV 的升级

插件将线程 KV 写入安装目录内的私有 SQLite，使用当前调用身份和 Host 提供的线程创建者校验读写。部署级 `default` 仅对部署 Owner 开放。

旧 Redis 数据通过安装目录中的只读 `legacy-thread-kv.json` 在启用前导入。格式为 `{version:1,threads:[[threadRef,[[key,rawJson], ...]], ...]}`。导入和完成回执在同一笔事务提交，保留旧记录的时间戳。

## 开发

```bash
pnpm --filter @clowder-ai/plugin-memory-contract build
pnpm --filter @clowder-ai/memory-plugin build
pnpm --filter @clowder-ai/memory-plugin test
```

管理页声明在 `console/pdl.yaml`，文案在 `console/i18n/`。宿主读取的是包内的 console 文件，不是插件运行时自己校验的 manifest。
