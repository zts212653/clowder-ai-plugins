# MiniMax Code Plugin for Clowder AI v2

[MiniMax Code](https://code.minimax.cn/docs/cli/quick-start) CLI（命令 `mcode`）的ACP 接入插件：`clowder-plugin.json` + 一个轻量 `hook.mjs`。Clowder 通过标准 ACP（`mcode acp`）把它接为协作成员；模型列表与思考强度档位由 Clowder 在 `session/new` 时自动探测。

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
| `usage.mode` | `direct` | `fetch_usage` / `probe_quota` 只读 `~/.minimax/auth` 共享登录态，请求官方 `coding_plan/remains`，展示 5 小时与每周窗口；令牌不落日志、不写盘；登录过期时卡片提示 `mcode login` |
| `hook.resolve_launch` | 探测可加载 `better-sqlite3` 的 Node | 本机默认 Node 与 mcode 原生模块 ABI 不匹配时，自动改用 `node@24` 等可用 Node 直跑 `cli.js acp`，找不到回退 `mcode acp` |
| `hook.check_auth` | 读登录态有效期 | 官方登录过期但配置了自定义服务商时仍判为可用 |

档位表随模型变化，所以不声明固定的 `runtime.defaultEffort`，由 Clowder 探测当前模型的默认值。

## 有意暂不声明

- `library`（指令 / MCP / Skills 写回）与 `accounts`（账号隔离；mcode 用 `MINIMAX_DATA_DIR` 或 `--profile` 切换数据目录）：写回格式还没核实，先不声明，避免写坏用户配置。
- `selfUpdate`（`mcode update`）：各安装方式下的行为还没核实，先不声明；npm 安装走 `npm` 升级，安装器安装重跑安装脚本。

## 已知问题

v2.1.0 上，新会话第一回合切模型后声明的档位会被丢弃（[clowder-ai#2505](https://github.com/zts212653/clowder-ai/issues/2505)）。上游已在 [clowder-ai#2511](https://github.com/zts212653/clowder-ai/pull/2511) 修复，截至本插件提交时尚未发版。

## 测试

```bash
node --test scripts/tests/discover.test.mjs
```
