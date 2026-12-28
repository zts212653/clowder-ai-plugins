# MiniMax Code Plugin for Clowder AI v2

[MiniMax Code](https://code.minimax.cn/docs/cli/quick-start) CLI（命令 `mcode`）的 ACP 接入插件：`clowder-plugin.json` + 一个轻量 `hook.mjs`。Clowder 通过标准 ACP（`mcode acp`）把它接为协作成员；模型列表与思考强度档位由 Clowder 在 `session/new` 时自动探测。

## 前置条件

- 本机已安装 MiniMax Code CLI，可执行 `mcode --version`（手动 npm 安装需要 Node.js 22.19+ 的 22.x，或 24 / 25 / 26）
- 已登录：`mcode login`（Global 账号用 `mcode login --region global`），或已用 `mcode provider` 配置自定义模型服务商

## 安装

```bash
clowder plugin install zts212653/clowder-ai-plugins --only mcode
```

本机还没有 CLI 时，可以在 **设置 → CLI 工具** 里一键安装：走官方安装器，或 `npm install -g @minimax-ai/code`。

## 清单字段与依据

| 字段 | 值 | 依据 |
|---|---|---|
| `runtime.args` | `["acp"]` | 官方 ACP 入口 `mcode acp` |
| `runtime.defaultEffortLevels` | `low` / `medium` / `high` / `xhigh` / `max` | mcode 0.8.8 在 `session/new`、`session/set_config_option` 回包的 `configOptions` 里按模型公布 `thinkingEffort`（category `thought_level`）的档位；实测 GLM 系为 `low` / `high` / `max`，`MiniMax-M4` 为 `low` / `medium` / `high` / `xhigh` / `max` / `default`，这里取并集，不含哨兵值 `default` |
| `auth.methods` | `mcode login`、`mcode login --region global` | 官方登录命令，在浏览器里完成 |
| `cliUpdate` | 官方安装器脚本、`npm: @minimax-ai/code` | [官方快速开始](https://code.minimax.cn/docs/cli/quick-start)（中国区文档） |
| `usage.mode` | `direct` | `fetch_usage` / `probe_quota` 只读 `~/.minimax/auth` 共享登录态，按登录区域请求官方 `coding_plan/remains`（仅 `cn`/`en`，未知区域 fail-closed 不发请求），展示 5 小时与每周窗口；自定义服务商模型的额度归其服务商；令牌不落日志、不写盘；登录过期时卡片提示 `mcode login` |
| `hook.resolve_launch` | 探测可加载 `better-sqlite3` 的 Node | 本机默认 Node 与 mcode 原生模块 ABI 不匹配时，自动改用 `node@24` 等可用 Node 直跑 `cli.js acp`，找不到回退 `mcode acp` |
| `hook.check_auth` | 读登录态有效期 | 官方登录过期但配置了自定义服务商时仍判为可用 |
| `hook.read_live` / `probe_quota` | 登录世代指纹 | 只对当前登录世代的 `loginEpoch` 做哈希（不含令牌）生成匿名账号 ID；额度探针仅在对当前活跃账号且记录匹配时查询，其余情况返回「额度未知」，不误报为过期或清零 |

档位表随模型变化，所以不声明固定的 `runtime.defaultEffort`，由 Clowder 探测当前模型的默认值。

`accounts.credentialFile` 只列 `auth/prod/cn/mcode-public/auth.json`；Global（`en`）或其它已支持区域的登录文件由 hook 从 `auth/prod/<region>/mcode-public/auth.json` 动态读取，未知区域不会发出额度请求（fail-closed）。

## 有意暂不声明

- `library`（指令 / MCP / Skills 写回）和独立账号额度未接入；`accounts.supportsQuota` 仅用于跟踪当前活跃登录世代的 Token Plan 窗口。账号探针仅跟踪当前登录世代；同一次登录续期不产生新记录。重新登录可能产生新记录，不推断两次登录是否属于同一个人，也不复制凭证。
- `selfUpdate`（`mcode update`）：各安装方式下的行为还没核实，先不声明；npm 安装走 `npm` 升级，安装器安装重跑安装脚本。

## 已知问题

v2.1.0 上，新会话第一回合切模型后声明的档位会被丢弃（[clowder-ai#2505](https://github.com/zts212653/clowder-ai/issues/2505)）。上游已在 [clowder-ai#2511](https://github.com/zts212653/clowder-ai/pull/2511) 修复（2026-12-24 合入）。

## 测试

```bash
node --test plugins/mcode/tests/*.test.mjs scripts/tests/discover.test.mjs
```
