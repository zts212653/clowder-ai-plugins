# 存储空间治理 0.1.0-alpha.10 发布候选

## 中文

候选标识为 `official.storage-governance`。用户可按卷、会话和类别查看磁盘占用。配套宿主支持隔离工位时，用户可查看自己账号的隔离项、逐项恢复，或在恢复期满后确认永久清理选中的工位。制品随附[中文](../../../packages/storage-governance/README.md)和[英文](../../../packages/storage-governance/README.en.md)使用说明。

发布候选沿用 [#249 的已验源码](https://github.com/zts212653/clowder-ai-plugins/tree/e70023913d6bb44e6500925be611c7ea04300b93/packages/storage-governance)。实际产品提交为 `f05a52368d680f3a5e946cd951d65674d3720d49`，包目录 Git 树为 `bdc3e60cd8f371e4b473717d45943c8a242861ad`。

Linux x64 使用 Node 24.18.0、npm 11.16.0、pnpm 9.15.9，通过仓库的 `scripts/pack-publish-artifact.mjs` 生成 37,421 字节的制品。SHA-256 与先前用于隔离验收的 .10 制品一致。

此 builtin 包没有生产、可选、peer 或捆绑依赖。目录检查按宿主和标准打包器的规则接受这种自包含归档，带运行依赖的包仍须提供发布者锁。

| 摘要 | 值 |
| --- | --- |
| SHA-256 | `8a040e936780856ed8e26b3921388b79eb5e8700426fc62dc707b8edabdacce9` |
| npm shasum | `ba9b30c0363b5639176c8ce50a9739e3bdf1dfbd` |
| npm integrity | `sha512-qlb7VyQsIHLsArngz5vrk1tk3DJ8upqUYmeIMZIPBpxBuXF9NWtEE3MpekG05JnuO98dBWV1nJrriQpGtghqVQ==` |

正常 npm 预发行须经非作者审查、必需 CI、受保护的 `main` 和具备此包发布权限的现有 npm 发布凭据。公开发现暂缓，等 registry 回读精确版本和完整性、公开宿主具备 [#2065](https://github.com/zts212653/clowder-ai/pull/2065) 及 [#2146](https://github.com/zts212653/clowder-ai/pull/2146) 对应能力，并完成常规管理器安装及账号范围内的扫描、恢复和逐项确认验收后，由独立目录 PR 上架。跟进人是 `codex`，复核日期为 2026-12-07 UTC。

## English

The candidate ID is `official.storage-governance`. Users can inspect disk usage by volume, conversation and category. A compatible Host also lets users see quarantined worktrees owned by their account, restore one, or confirm permanent removal of a single item after the recovery period. The artifact includes both the [Chinese guide](../../../packages/storage-governance/README.md) and the [English guide](../../../packages/storage-governance/README.en.md).

The candidate preserves [the tested #249 source](https://github.com/zts212653/clowder-ai-plugins/tree/e70023913d6bb44e6500925be611c7ea04300b93/packages/storage-governance). The product commit is `f05a52368d680f3a5e946cd951d65674d3720d49`, and the package tree is `bdc3e60cd8f371e4b473717d45943c8a242861ad`. The canonical Linux x64 pack produced 37,421 bytes with Node 24.18.0, npm 11.16.0, and pnpm 9.15.9. Its SHA-256 above matches the artifact used in the earlier isolated acceptance run.

This builtin archive has no production, optional, peer, or bundled dependencies. Catalog validation follows the Host and canonical packer for this self-contained layout. A publisher lock remains required for packages with runtime dependencies.

The npm prerelease goes through independent review, required checks, protected `main`, and the existing npm publishing credentials authorized for this package. Catalog discovery stays deferred until the registry confirms the exact version and integrity, a public Host ships the capabilities from [#2065](https://github.com/zts212653/clowder-ai/pull/2065) and [#2146](https://github.com/zts212653/clowder-ai/pull/2146), and ordinary Plugin Manager installation plus account-scoped scan, restore and per-item confirmation pass in isolated acceptance. A separate reviewed catalog PR activates discovery. The follow-up owner is `codex`, with a review date of 2026-12-07 UTC.
