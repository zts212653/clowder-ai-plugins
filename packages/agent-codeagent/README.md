# CodeAgent 双模式接入插件

[English](README.en.md)

本插件为 Host 提供 `official.agent-codeagent`，同时声明两个载体：主力的 `codeagent`（原生 `serve`，即 app_server 模式）和后备的 `codeagent-cli`（Claude 兼容的 `--print --output-format stream-json` 模式）。两种模式共享本地 `.cac` 配置、模型缓存与会话历史，可分别用于内网验收中的不同版本。

Host 负责授权工作目录、可执行文件和私有运行目录；插件只负责启动原生进程、投影事件、记录原生绑定与本地历史。

## 本地安装

Windows 版本化安装会为本次调用设置 `CLI_INSTALL_DIR`，并优先使用所选版本的 `bin` 目录。若探测就绪但调用没有任何输出，请确认启动器与版本目录来自同一安装。旧版插件可临时将已安装版本的 `versions/<版本>/bin` 加入用户 PATH 后重启应用，升级后移除临时项。

在仓库根目录安装依赖并构建测试：

```bash
pnpm install
pnpm --filter @clowder-ai/agent-codeagent test
```

然后在 Host 的「设置 → 插件」选择从本地目录安装，目录指向 `packages/agent-codeagent`。安装后需要在成员设置里选择客户端与载体：日常使用选 `codeagent`，只有在内网旧版本不支持 `serve`，或需要与 Claude Code 参数完全对齐时才选 `codeagent-cli`。

## 双模式说明

`codeagent` 模式（推荐）会启动本机 `codeagent serve`，通过 HTTP/SSE 驱动会话。MCP 配置写入隔离的 Shadow HOME 下的 `.cac.json`，不会污染真实主目录；只读会话额外写入 `permissions.deny` 设置文件。会话终态优先取自 SSE，SSE 中断时回退到本地 JSONL transcript 恢复。

`codeagent-cli` 模式直接调用 `codeagent --print --output-format stream-json`，参数与 Claude Code 打印模式一致：`--permission-mode`、`--model`、`--effort`、`--append-system-prompt-file`、`--mcp-config` 与 `--add-dir`。启动前会用 `--help` 探测可用参数并裁剪旧版本不认识的开关，因此 1.2605 也能正常运行。若旧版本忽略 `stream-json` 而只输出纯文本，插件会降级为文本事件，不会中断会话。

当前 `codeagent-cli` 不支持原生压缩；需要压缩历史时请使用 `codeagent` 模式。

## Windows 注意事项

- `codeagent.cmd` / `.bat` 是企业常见的包装脚本，插件通过 `cmd.exe /d /s /c call` 启动，避免参数被错误转义。
- 直接调用 `codeagentcli.exe` 时会自动补充安装目录下的 `custom/cert.pem` 到 `NODE_EXTRA_CA_CERTS`，用于内网企业根证书；如果已有该变量则保持原值。
- 1.2616 起安装目录使用 `versions/<版本>/bin` 布局，插件同时兼容扁平 `bin` 布局。
- 工作目录中的 8.3 短路径会先转成真实长路径，避免 `serve` 的 SSE 路由按目录匹配失败。
- IDE 自带的 Electron 壳（`resources/app.asar` 旁的同名启动器）会被识别并跳过，避免误用图形客户端。

## 内网验收清单

1. 确认 `codeagent` 模式的 MCP 注入：启动一轮带 MCP 的会话，检查隔离 HOME 下 `.cac.json` 的 `mcpServers` 只包含 Host 批准的服务器，真实用户主目录未被改写。
2. 确认版本差异：1.2605 下重点验证 `codeagent-cli` 的参数裁剪与纯文本降级；1.2615 及以上验证 `codeagent` 的 SSE 流式文本、思考、工具调用与用量。
3. 确认只读会话：`permissions.deny` 与 `--permission-mode plan` 生效，写文件和执行工具被拒绝。
4. 确认取消与压缩：`cancel` 会中止原生进程并停止 SSE；`codeagent` 的压缩调用 `/summarize` 并发布压缩证据。
5. 确认历史：本地历史列表与详情来自 `.cac/history.jsonl`，缺失时回退扫描 `projects/*/*.jsonl`。

## 安全边界

插件不会读取或改写真实用户主目录中的 MCP 配置，只读取 `.cac` 的模型缓存与凭据存在性判断登录状态。会话 ID 必须匹配声明中的模式，本地历史路径会做符号链接与越界校验。
