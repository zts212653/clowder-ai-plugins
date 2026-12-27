# ZCode Plugin for Clowder Air

把 ZCode 桌面端自带的 Agent 接入为猫咖成员。

ZCode 的命令行 `zcode.cjs` 不支持 ACP，只有私有的 ZCode Protocol（`zcode.cjs app-server`，stdio JSON-RPC）。插件自带零依赖的桥，对猫咖说标准 ACP，对内启动并驱动 app-server：

```
Clowder ──ACP──> bin/zcode-acp.mjs ──ZCode Protocol──> zcode.cjs app-server ──> 模型 API
```

## 核心能力

- **完整会话**：流式输出、思考过程、工具调用、图片输入、续聊、中途插话与停止。模型列表和每个模型的思考档位由 ZCode 实时报告。
- **与桌面端隔离**：会话、日志和配置放在 `~/.zcode-acp`，不读写桌面端的 `~/.zcode`。如果两边的数据目录互相包含或软链到同一处，桥会拒绝启动，也不会往里写密钥；资源库分发到两边的同一份技能与指令不受影响。
- **资源库同步**：指令、MCP 和 Skills 写入 `~/.zcode-acp/.zcode/`。每轮的首个模型请求会等 MCP 连接完成再发出（卡住的服务器最多等 15 秒）。
- **账号与 API 服务商**：粘贴 API Key 即可用；也可在「API 服务商」勾选同步到 ZCode，或给单个成员绑定独立密钥。绑定后该成员只使用这一把密钥。智谱和 Z.ai 的 Coding Plan 地址自动使用 ZCode 内置模板。
- **密钥保护**：密钥只写入权限为 0600 的文件，不进入启动参数，也不传给 ZCode 执行的工具进程。

## 前提

- macOS，已安装 [ZCode 桌面端](https://zcode.z.ai)（在 4.2.1 / 内置 CLI 0.18.4 上验证）。不需要打开桌面端。
- `PATH` 中的 `node` 为 Node 24（ZCode CLI 依赖 `node:sqlite`）。
- 一把模型 API Key。桌面端的登录态加密保存在系统钥匙串里，不能复用。

## 安装

```bash
clowder plugin install zts212653/clowder-ai-plugins --only zcode-acp
```

然后在「设置 → 账号」给 ZCode 粘贴 API Key：

- 直接粘贴 Key：按国内 BigModel Coding Plan 处理。
- 粘贴 JSON 可指定其他套餐：`{"template":"zai-api","apiKey":"..."}`。`template` 是 ZCode 内置服务商模板的 ID，例如 `zai-api`（国际 Coding Plan）、`bigmodel-standard-api`、`deepseek`、`anthropic`。
- 自定义端点：`{"baseUrl":"...","apiType":"anthropic-messages","models":["..."],"apiKey":"..."}`，`apiType` 还支持 `openai-chat-completions` 和 `openai-responses`。

## 说明

- 插件 ID 是 `zcode-acp`，因为 `zcode` 是猫咖资源库内置的桌面端目标，同名插件的资源库声明会被忽略。
- 项目级 MCP 写入项目内的 `.zcode/config.json`，这个文件与 ZCode 桌面端共用，桌面端打开同一项目时也会读到。
- 默认移除子代理、定时任务、向用户提问和计划模式切换这几类工具：它们在 ACP 里没有对应通道，或应由猫咖管理。
- ZCode 可能把耗时命令放到后台并先结束本轮，后台命令的结果不会自动回报到话题。
- 没有提供 ZCode 的一键安装与升级，请用桌面端自带的更新。Windows 和 Linux 未验证。
- 桥的全部选项见 `node bin/zcode-acp.mjs --help`；设置 `ZCODE_ACP_DEBUG=1` 可在 stderr 查看 ZCode 原始事件。

## 测试

```bash
node --test plugins/zcode-acp/tests/*.test.mjs
```

测试使用临时目录和本地假模型，不消耗额度。需要真实 ZCode 的用例在未安装 ZCode.app 时自动跳过。
