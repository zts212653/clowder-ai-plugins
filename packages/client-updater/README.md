# 客户端更新

[English guide](README.en.md)

`official.client-updater` 是 Host 无关的更新选轨插件。它只读取清单、比较版本并选择快轨或全量目标。下载、SHA256/大小校验、A/B 切槽、安装器拉起和重启都由 Host 的受控更新原语执行，插件不启动进程、不写安装目录。

本阶段交付独立 `.tgz`，待支持双槽的 Windows 安装版实机验收通过后再申请目录发布。安装和启用前请核对包摘要。便携版和开发版不执行自更新。

## 配置

| 配置 | 说明 |
| --- | --- |
| `source` | `github-releases`（默认）或 `generic-manifest`。 |
| `owner` / `repo` | GitHub 仓库，默认 `zts212653/clowder-ai`。 |
| `githubBase` | GitHub API 基址，默认 `https://api.github.com`。兼容服务可带 `/api/v3`。GitHub 路径要求清单与文件可匿名下载。 |
| `githubToken` | 可选 secret，仅 `host.secrets.get`。只发送到 GitHub API origin，不随清单或资产请求转发。 |
| `manifestUrl` | 通用静态清单地址。与 `source=generic-manifest` 一起使用，不允许 query/fragment。 |
| `headers` | 可选 secret JSON，仅 `host.secrets.get`。用于读取同源清单和下载同源文件。 |
| `channel` | `stable` 或 `beta`。`stable` 拒绝预发布版本。 |
| `autoCheck` / `autoDownload` | 静默检查与后台下载策略。`autoCheck=false` 时手动检查仍可用。 |
| `allowInsecureOrigin` | 最多一个 loopback / RFC 1918 origin，只有该 origin 允许明文 HTTP。局域网带凭据时必须使用 HTTPS。 |

普通配置只经 `host.config.get` 读取。`githubToken` 与 `headers` 只经 `host.secrets.get` 读取。检查结果只带必要的发布地址和文件信息，省去凭据和授权配置。

## 接入

`plugin.yaml` 在 feature 上声明 `resources: [{ type: host-capability, id: client-updates }]`。`create().start(host)` 返回：

```ts
{
  actions: {
    'clientUpdates.check': ({ info, manual }) => provider.check(info, { manual }),
    'clientUpdates.present': (state) => provider.present(state),
  },
  configRefresh,
  stop,
}
```

不需要 `host.clientUpdates.register`。Host 保存配置后调用 `configRefresh` 重新读取并替换 provider。`createUpdateProvider` 保持导出，供独立测试和受控调用。

使用 `clientUpdates.check` 可读取 `{ autoCheck, autoDownload, target, fallback?, manifestUrl?, failure? }`。无更新时 `target=null`。手动检查遇到配置错误或无法读取清单时，额外返回固定的 `failure` 值 `configuration` 或 `source`，可在桌面重试。自动检查遇到同类问题时保持静默。Windows 安装版必须具备同源、带完整性信息的全量修复包，才会收到附带 `fallback` 的快轨提案。Desktop 独立验证文件内容。已出现在 `failedVersions` 的版本只能走全量修复。

`clientUpdates.present({ phase, version, progress })` 返回单行中文状态。`progress` 内部统一为 `0..1`，只有文案渲染百分比：

- `checking` / `idle`：`null`（完全静默）
- `available`：`发现新版本 vX.Y.Z · 立即下载`（`download`）
- `downloading`：`正在更新 vX.Y.Z · 48%`（`progress: 0.48`）
- `verifying`：`正在校验 vX.Y.Z`
- `ready`：`vX.Y.Z 已就绪 · 立即重启更新`（`restart`）
- `applying`：`正在应用 vX.Y.Z · 即将重启`
- `failed`：`更新失败 · 重试`（`retry`）

## 清单

通用源读取标准 `update-manifest.json`，资产必须与清单同源：

```json
{
  "version": "1.6.0",
  "publishedAt": "2026-11-01T12:00:00.000Z",
  "releaseNotes": "Fix things",
  "channel": "stable",
  "fastRuntime": {
    "win32-x64": {
      "minShellVersion": "1.4.0",
      "maxShellVersion": "1.5.9",
      "url": "https://updates.example.com/releases/runtime-1.6.0.tar.gz",
      "sha256": "<64-hex>",
      "size": 1048576,
      "assetName": "runtime-1.6.0.tar.gz",
      "entry": "packages/api/dist/index.js"
    }
  },
  "fullInstaller": {
    "win32-x64": {
      "url": "https://updates.example.com/releases/app-1.6.0-setup.exe",
      "sha256": "<64-hex>",
      "size": 8388608,
      "assetName": "app-1.6.0-setup.exe"
    }
  }
}
```

快轨只接受 `.tar.gz`，入口固定为 `packages/api/dist/index.js`，`minShellVersion`/`maxShellVersion` 必须合法。壳版本不兼容、缺少快轨、快轨条目异常或该版本已回滚时自动回落全量安装器。GitHub 源的 release tag（可带 `v`）必须与清单 `version` 完全一致，清单资产名为 `update-manifest.json`。`stable` 通道不接收预发布 release/tag。

## 本地安装

从「设置 → 插件集成」上传构建出的插件归档，安装后启用。`package.json` 的 `files` 已包含 `dist`、`plugin.yaml`、`assets` 与两份 README，`assets/icon.svg` 随包发布。
