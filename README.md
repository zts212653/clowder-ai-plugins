# Clowder Plugins

[Clowder AI](https://github.com/zts212653/clowder-ai) **官方维护**的插件仓库，提供官方外部 CLI 成员与独立功能扩展，同时负责全网 GitHub 插件发现索引的定时构建。

> **关于插件开发与发布**
> - **官方维护定位**：本仓库由 Clowder AI 官方维护，收录官方外部插件并托管全网发现索引（`dist/discover.json`）。
> - **在自己的公开仓库开发即可，无需提 PR**：猫咖直接扫描全 GitHub 带有 `clowder-plugin` 标签的公开仓库。开发者无需把插件提交到本仓，在自己的公开仓库独立开发、发版和维护，即可被全网自动发现与安装。
> - **需要新的宿主接口？欢迎直接提需求**：在自己仓库开发插件时，如果现有协议字段、Hook 动作、UI 槽位或宿主能力不够用，欢迎直接到主仓 [Clowder AI Issues](https://github.com/zts212653/clowder-ai/issues) 或本仓 [Plugin Issues](https://github.com/zts212653/clowder-ai-plugins/issues) 提交说明。经评估符合架构定位与通用需求后，我们会将对应接口合入猫咖主干。

---

## 全网自动发现（独立仓库零 PR 发布）

猫咖直接扫描全 GitHub 公开仓库。只需满足以下三项条件，你的插件就会自动出现在猫咖的 **设置 → 插件 → 发现** 与 `clowder plugin discover` 列表中，用户可直接安装与更新：

1. **公开仓库**：在你自己的 GitHub 账号或组织下托管插件代码，仓库状态为公开、未归档且非 Fork（`archived:false fork:false`）。
2. **添加仓库标签**：为仓库添加 GitHub Topic **`clowder-plugin`**。
3. **提供合法清单**：在默认分支根目录放置 **`clowder-plugin.json`**（单插件仓库），或放置 **`clowder-plugins.json`** 索引文件并指向各子目录的 `clowder-plugin.json`（多插件合集仓库）。

**索引刷新机制**：本仓 GitHub Actions（[`.github/workflows/discover.yml`](.github/workflows/discover.yml)）每 **30 分钟**扫描一次全网 `topic:clowder-plugin` 仓库，并将预聚合索引发布至 `dist` 分支的 `discover.json`；当预聚合索引不可用时，猫咖客户端自动降级直连 GitHub Search API 扫描。

---

## 官方收录插件

| 插件 | ID | 类型 / 协议 | 说明 |
| --- | --- | --- | --- |
| **[CodeArts](plugins/codearts)** | `codearts` | ACP Bridge (`codearts serve`) | 接入 CodeArts 协作成员 |
| **[iCode](plugins/icode)** | `icode` | ACP (`icode acp --approval bypass`) | 接入 iCode 协作成员 |
| **[MiniMax Code](plugins/mcode)** | `mcode` | ACP (`mcode acp`) | 接入 MiniMax Code 协作成员 |
| **[ZCode](plugins/zcode-acp)** | `zcode-acp` | ACP Bridge (`zcode.cjs app-server`) | 接入 ZCode 协作成员 |
| **[Qoder](plugins/qoder)** | `qoder` | ACP (`qodercli --acp`) | 接入 Qoder（国际版）协作成员 |
| **[Qoder CN](plugins/qoder-cn)** | `qoder-cn` | ACP (`qodercn --acp`) | 接入 Qoder CN 协作成员 |
| **[Doubao CLI](plugins/doubao)** | `doubao` | ACP (`doubao acp serve`) | 接入豆包 CLI 协作成员 |
| **[ChatGPT Dot](plugins/chatgpt-dot)** | `chatgpt-dot` | ACP Bridge (MCP server + https tunnel) | 接入 ChatGPT 云端的 dot 协作成员 |
| **[快捷用语](plugins/quick-phrases)** | `quick-phrases` | Manifest v2 · `composer_toolbar` | 按分类管理和搜索常用语，插入当前草稿 |
| **[多猫协作快照](plugins/team-snapshot)** | `team-snapshot` | Manifest v2 · `skill` | 按需查看公屏负载、静默和待处理话题，无后台服务 |
| **[GenOffice](plugins/genoffice)** | `genoffice` | Manifest v2 · `content-provider` | 离线阅读 Word、PowerPoint 和 Excel，另存带修订的 DOCX 副本 |
| **[华为云](plugins/hcloud)** | `hcloud` | Manifest v2 · `lifecycle` + `skill` | 管理华为云资源 |
| **[语音听写](plugins/voice-input)** | `voice-input` | Manifest v2 · `service` + `speech` | 离线本地 SenseVoice 语音识别，按需下载运行库与模型 |

---

## 安装与更新

在猫咖界面打开 **设置 → 插件**，即可浏览全网发现的插件，并完成一键安装、启停、检查更新、升级与卸载（热重载生效）。

也可以通过命令行操作：

```bash
# 浏览全网自动发现的插件
clowder plugin discover

# 安装本官方合集中的所有插件
clowder plugin install zts212653/clowder-ai-plugins

# 仅安装指定插件（按 ID 或子目录路径）
clowder plugin install zts212653/clowder-ai-plugins --only icode,quick-phrases
clowder plugin install https://github.com/zts212653/clowder-ai-plugins --path plugins/icode

# 安装任意开发者独立仓库的插件
clowder plugin install <owner>/<repo>

# 检查更新并升级已安装插件
clowder plugin check
clowder plugin update --all
```

---

## 开发自己的插件

### 1. CLI 成员插件（`schemaVersion: 1`）

一个 CLI 插件是一个包含 `clowder-plugin.json`、可选 `assets/` 与可选语言无关 Hook 脚本/可执行文件的目录：

```text
my-cli/
├── clowder-plugin.json    # 必需：声明式插件清单（schemaVersion: 1）
├── assets/
│   ├── icon.png           # 可选：CLI 品牌图标
│   └── cat-avatar.jpg     # 可选：猫咖主题头像
└── hook.mjs               # 可选：任意语言编写的可执行文件或脚本（Node/Python/Go/Rust/Shell 等）
```

- **零代码模式**：标准 ACP CLI 仅需一个 `clowder-plugin.json`。猫咖自动处理 ACP 会话运行、`session/new` 模型探测、资源库写回（指令 / Skills / MCP）、文件级多账号隔离与升级提示。
- **语言无关 Hook 协议**：在清单中声明 `hook.command`（或 `hook.commandByOs`）与 `hook.actions`。猫咖向 `stdin` 写入单行 JSON：
  ```json
  {"action":"probe_models","pluginId":"...","pluginDir":"...","os":"darwin","binPath":"...","configDir":"...","payload":{}}
  ```
  并从 `stdout` 读取单行 JSON 响应：
  ```json
  {"ok":true,"result":{...}}
  ```

### 2. 推荐能力规范（CLI / 工具插件）

对外发布 CLI 成员或工具插件时，**不要只放一个跳转官网下载的 `installUrl` 外链**，优先在插件内做成端到端闭环：

- **下载安装与卸载一条龙**：通过 `install` / `update` / `uninstall` 生命周期钩子与 `install_cli` / `check_latest` / `update_cli` 钩子（或 `cliUpdate.installScript` / 包管理器声明）实现猫咖内一键下载安装、版本检测、原地升级与安全卸载（复用用户既有安装，卸载仅清理插件托管的二进制与 PATH，绝不删用户凭据与配置）。
- **用量与额度管理**：若目标工具或平台提供配额/积分查询接口，优先声明 `usage.mode: "direct"` + `fetch_usage` 与 `accounts.supportsQuota: true` + `probe_quota`，让用户直接在猫咖「用量」与「账号」页查看真实额度。
- **开箱即用**：补齐 `library` 资源库写回（指令 / MCP / Skills）与 `accounts` 登录隔离，尽量让用户装完插件即可完成「安装 → 登录 → 使用 → 看额度 → 升级 → 卸载」全流程。

### 3. Manifest v2 扩展与本仓构建测试（`schemaVersion: 2`）

Manifest v2 扩展需运行在支持 Manifest v2 的猫咖宿主中。每个界面扩展目录自带清单、独立打包的 HTML 入口与字体许可，运行时无需构建工具或额外后台进程；建议按需只安装需要的插件 ID：

```bash
clowder plugin install zts212653/clowder-ai-plugins --only quick-phrases,genoffice
```

如需在本仓从源码重新构建并运行浏览器测试，请准备 Node 24 与本地 Chromium（必要时通过 `CHROME_PATH` 指定浏览器路径；浏览器测试会拦截所有外部网络请求）：

```bash
npm ci
npm run build
npm test

# 仅构建并测试单个扩展
npm --prefix plugins/genoffice run build
npm --prefix plugins/genoffice test
```

`scripts/build-plugin.mjs` 会为每个扩展页面独立打包（iframe 无法直接导入宿主 CSS）。`scripts/tier1/tokens.css` 与 `scripts/tier1/primitives.css` 中的控件样式同步自猫咖主仓 `web/src/styles`；更新样式时请检查宿主主题与界面风格查询参数、浅色/深色模式、键盘焦点以及最小分屏宽度。内嵌的 Noto Sans SC Variable 子集覆盖界面常用字，其余字形回退本地字体。

---

## 接口需求与反馈

如果你在独立仓库开发插件时遇到以下情况，欢迎直接提交 Issue：

- 现有清单字段、Hook 动作、UI 槽位或宿主接口无法满足插件需求；
- 需要主干新增通用的扩展能力或协议支持；
- 发现官方插件或全网自动发现索引的问题。

提交入口：
- **宿主接口 / 主干能力需求**：[Clowder AI 主仓 Issues](https://github.com/zts212653/clowder-ai/issues)
- **官方插件 / 发现索引相关**：[Clowder Plugins Issues](https://github.com/zts212653/clowder-ai-plugins/issues)

---

## 旧版 v1 兼容说明

- **旧版插件仓地址**：原 v1 插件 monorepo 已迁至 [`zts212653/cat-cafe-plugins`](https://github.com/zts212653/cat-cafe-plugins)。仍需维护旧版 v1 插件的本地克隆可执行 `git remote set-url origin https://github.com/zts212653/cat-cafe-plugins.git`。
- **`catalog/` 目录**：根目录 `catalog/` 为旧版 v1 客户端（`v0.14.1`）读取插件目录所需，在 v1 停服前保持保留，请勿删除。
