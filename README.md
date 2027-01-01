# Clowder Plugins

> **仓库更名提醒（外部贡献者必读）**：原 `zts212653/clowder-ai-plugins`（v1 插件 monorepo）已更名为 [`zts212653/cat-cafe-plugins`](https://github.com/zts212653/cat-cafe-plugins)，本仓复用旧名承载 **Clowder AI v2** 轻量插件集合。本机仍指向旧地址的贡献者请先执行：
> `git remote set-url origin https://github.com/zts212653/cat-cafe-plugins.git`
>
> **v1 兼容保留**：根目录 `catalog/` 为 v1 客户端（`main` / `v0.14.1`）读取插件目录所需，在 v1 正式停服前请勿删除。

External CLI harnesses and standalone extensions for [Clowder AI](https://github.com/zts212653/clowder-ai).

## Included Plugins

| Plugin | ID | Protocol | Highlights |
|---|---|---|---|
| **[CodeArts](plugins/codearts)** | `codearts` | ACP Bridge (`codearts serve`) | 接入 CodeArts 协作成员 |
| **iCode** | `icode` | ACP (`icode acp --approval bypass`) | 接入 iCode 协作成员 |
| **[MiniMax Code](plugins/mcode)** | `mcode` | ACP (`mcode acp`) | 接入 MiniMax Code 协作成员 |
| **[ZCode](plugins/zcode-acp)** | `zcode-acp` | ACP Bridge (`zcode.cjs app-server`) | 接入 ZCode 协作成员 |
| **[Qoder](plugins/qoder)** | `qoder` | ACP (`qodercli --acp`) | 接入 Qoder（国际版）协作成员 |
| **[Qoder CN](plugins/qoder-cn)** | `qoder-cn` | ACP (`qodercn --acp`) | 接入 Qoder CN 协作成员 |
| **[ChatGPT Dot](plugins/chatgpt-dot)** | `chatgpt-dot` | ACP Bridge (MCP server + https tunnel) | 接入 ChatGPT 云端的 dot 协作成员 |
| [快捷用语](plugins/quick-phrases) | `quick-phrases` | Manifest v2 · composer_toolbar | 按分类管理和搜索常用语，插入当前草稿 |
| [多猫协作快照](plugins/team-snapshot) | `team-snapshot` | Manifest v2 · skill | 按需查看公屏负载、静默和待处理话题，无后台服务 |
| [GenOffice](plugins/genoffice) | `genoffice` | Manifest v2 · content provider | 离线阅读 Word、PowerPoint 和 Excel，另存带修订的 DOCX 副本 |
| **[华为云](plugins/hcloud)** | `hcloud` | Manifest v2 · lifecycle + skill | 管理华为云资源 |
| [语音听写](plugins/voice-input) | `voice-input` | Manifest v2 · service + speech | 离线本地 SenseVoice 语音识别，按需下载运行库与模型 |

### Manifest v2 extensions

Use a host with Manifest v2 support. Each directory ships its own manifest,
self-contained HTML entry and font license. Install only the IDs you want.

```sh
clowder plugin install zts212653/clowder-ai-plugins --only quick-phrases,genoffice
```

No build or background process is needed at runtime. To rebuild the committed
entries from source, use Node 24 and a local Chromium browser. Set `CHROME_PATH`
to the browser executable if necessary. The browser tests intercept all requests.

```sh
npm ci
npm run build
npm test
# Or build and test just one surface
npm --prefix plugins/genoffice run build
npm --prefix plugins/genoffice test
```

The build in `scripts/build-plugin.mjs` bundles each page separately. The
iframe cannot import CSS from the parent. `scripts/tier1/tokens.css` and the
selected controls in `primitives.css` come from Air's `web/src/styles`.
When refreshing those styles, check the host theme and UI style query parameters,
light and dark mode, keyboard focus, and the smallest supported split pane.
The embedded Noto Sans SC Variable subset covers UI text. Other glyphs use
local fonts.

## Install & Update

Install all plugins in this collection:

```bash
clowder plugin install zts212653/clowder-ai-plugins
```

Install specific plugin(s) only:

```bash
clowder plugin install zts212653/clowder-ai-plugins --only icode,quick-phrases
# or by subpath:
clowder plugin install https://github.com/zts212653/clowder-ai-plugins --path plugins/icode
```

Check for updates & upgrade:

```bash
clowder plugin check
clowder plugin update --all
```

Or open **Settings → Plugins** in the Clowder UI to browse discovered plugins, install, toggle, check updates, update, or remove plugins with hot reload.

## Auto-Discovery (No PR Needed)

Any public GitHub repository tagged with the topic **`clowder-plugin`** (containing a valid `clowder-plugin.json` at the root or a `clowder-plugins.json` collection index) is automatically discovered by Clowder-L and shown in **Settings → Plugins → Discover** and `clowder plugin discover`.

The GitHub Actions workflow in this repository refreshes the pre-aggregated index on the `dist` branch (`discover.json`) every 30 minutes; Clowder clients fall back to querying GitHub Search API directly whenever the index is unavailable.

## Writing Your Own CLI Plugin

A plugin is a directory containing `clowder-plugin.json` plus optional `assets/` and an optional language-agnostic hook script/binary:

```text
my-cli/
├── clowder-plugin.json    # Required declarative manifest (schemaVersion: 1)
├── assets/
│   ├── icon.png           # Optional CLI brand icon
│   └── cat-avatar.jpg     # Optional Cat Cafe theme avatar
└── hook.mjs               # Optional executable/script in ANY language (Node, Python, Go, Rust, Shell...)
```

- **Zero-code mode**: Standard ACP CLIs only need `clowder-plugin.json`. Clowder handles ACP execution, `session/new` model probing, library sync (instructions / skills / MCP), file-based isolated accounts, and CLI upgrade hints automatically.
- **Language-agnostic Hook protocol**: Declare `hook.command` (or `hook.commandByOs`) and `hook.actions`. Clowder writes one JSON line to `stdin`:
  ```json
  {"action":"probe_models","pluginId":"...","pluginDir":"...","os":"darwin","binPath":"...","configDir":"...","payload":{}}
  ```
  and reads one JSON line from `stdout`:
  ```json
  {"ok":true,"result":{...}}
  ```

## Recommended Plugin Capabilities (推荐能力规范)

对外发布 CLI 成员或工具插件时，**不要只放一个跳转官网下载的 `installUrl` 外链**，优先在插件内做成端到端闭环：

- **下载安装与卸载一条龙**：通过 `install` / `update` / `uninstall` 生命周期钩子与 `install_cli` / `check_latest` / `update_cli` 钩子（或 `cliUpdate.installScript` / 包管理器声明）实现猫咖内一键下载安装、版本检测、原地升级与安全卸载（复用用户既有安装，卸载仅清理插件托管的二进制与 PATH，绝不删用户凭据与配置）。
- **用量与额度管理**：若目标工具或平台提供配额/积分查询接口，优先声明 `usage.mode: "direct"` + `fetch_usage` 与 `accounts.supportsQuota: true` + `probe_quota`，让用户直接在猫咖「用量」与「账号」页查看真实额度。
- **开箱即用**：补齐 `library` 资源库写回（指令 / MCP / Skills）与 `accounts` 登录隔离，尽量让用户装完插件即可完成「安装 → 登录 → 使用 → 看额度 → 升级 → 卸载」全流程。
