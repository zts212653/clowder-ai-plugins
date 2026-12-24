# CodeArts Plugin for Clowder Air

华为云 CodeArts Agent CLI（码道 CLI）的猫咖外部插件，提供安装、升级、卸载一条龙，并将 CodeArts 接入为猫咖成员，打通资源库同步、外部模型同步与真实积分额度管理。

## 核心能力

- **安装、升级与卸载一条龙**：
  - 安装插件时自动检测本机 `codearts`：若未安装则从华为云官方 OBS 清单按当前系统架构（macOS / Linux / Windows，含 AVX2 / musl / Rosetta 检测）一键下载并原子部署到 `~/.codeartsdoer/installers`，自动写入可回滚的用户 `PATH`；若本机已有用户手动安装的 `codearts`，则原样复用。
  - 在猫咖 **设置 → CLI 工具** 中支持实时版本检测（`check_latest`）、带进度条的一键下载安装（`install_cli`）与原地升级（`update_cli`），不再跳转官网手动下载。
  - 卸载插件时自动清理本插件托管的 `installers` 二进制与 `PATH` 记录，并移除 `codearts_cli.json` 中的失效 hook 引用；**保留**用户账号凭据、会话记录与自行安装的 `codearts`。
- **本地服务桥接 ACP**：CodeArts CLI 默认禁用原生 `acp` 命令，但保留完整的无头服务 `codearts serve`（OpenCode HTTP + SSE 协议）。插件自带零依赖 `acp-bridge.mjs`，以随机一次性密码拉起本机回环服务并翻译为标准 ACP，支持流式输出、思考过程、工具调用、断点续聊与中途取消；退出时自动回收子进程。
- **资源库同步**：指令写入 `~/.codeartsdoer/AGENTS.md`，MCP 写入 `~/.codeartsdoer/codearts_cli.json`（`opencode` 格式），Skills 同步至 `~/.codeartsdoer/skills`。
- **外部 API 服务商同步（防重启丢失）**：将猫咖「API 服务商」按需写入 `codearts_cli.json`，并自动注册极薄的 `codearts-provider-hook.mjs` 到 `plugin` 列表——在 CodeArts 每次启动重算 `enabled_providers` 白名单时把自定义模型通道加回，重启不丢失。
- **账号与真实用量管理**：支持 `codearts auth login` 浏览器登录、多账号隔离运行（独立 `KERNEL_CONFIG_DIR` / `KERNEL_DATA_DIR` / `OPENCODE_CONFIG`），并通过华为云 SDK-HMAC-SHA256 官方接口（仅限 `snap-access.cn-north-4.myhuaweicloud.com` 与 `opengw.developer.huaweicloud.com`）展示剩余总积分、分包明细与每日免费额度。

## 安装

```bash
clowder plugin install zts212653/clowder-ai-plugins --only codearts
```

或直接在猫咖 **设置 → 插件 → 发现** 中搜索 `CodeArts` 点击安装（自动完成 CLI 部署）。

## 测试

```bash
node --test plugins/codearts/tests/codearts.test.mjs
```
