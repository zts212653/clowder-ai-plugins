# 用量洞察（official.usage-lens）

只读汇总本机 Agent 调用的用量与成本。数据来自 Host 已批准的使用量读取接口
`context.usage.listInvocations`（Contract `0.4.0-candidate.0`，SDK
`0.3.0-beta.2-candidate.15`）；插件不自行扫描日志、不估算 Host 未报告的成本。

[English guide](README.en.md)

## 三入口

| 入口 | 锚点 | 视图 |
| --- | --- | --- |
| 左侧导航 | `nav.cafe` | 对话维度（`usageLens.page`） |
| 面板工具 | `panel.tools` | 侧栏用量（`usageLens.beside`，并排打开） |
| 成员页操作 | `members.actions` | Agent 维度（`usageLens.agents`） |

## 数据与存储

- 物化索引：`context.dataPath/usage-index.sqlite`（WAL）。主键与幂等键均为
  `(invocationId, catId)`；重复回填只更新同一行。
- 断点回填：游标与过滤条件写入 `context.storage`（键 `usage-lens:checkpoint:v1`）。
  每一页先提交 SQLite，再写检查点；中断后最多重读一页，UPSERT 保证不重复。
  空页也可能带游标，必须继续跟随（Host 契约）。
- 增量续跑：完成后从最近一条 `recordedAt` 前 1 小时重叠读取，接住迟到入账。
- `accountRef` 只保存 Host 生成的匿名引用，不保存任何账号、邮箱或登录身份。

## 成本口径

- **精确成本**：`costEstimated === false`。
- **估算成本**：`costEstimated === true`；`costEstimated` 缺省时也归入估算，
  不把未声明精确的数字显示成精确。
- Token 汇总只用 Host 报告的值，缺省计为未知而不是 0。

## 接口

`GET api?view=status|rows|threads|agents|summary|beside|csv&range=all|7d|30d`
（另支持 `sinceMs` / `untilMs` / `threadId` / `catId` / `model` / `limit` / `offset`）。

`POST api` body `{ action: "sync", maxPages? }` 或 `{ action: "resync" }`。
GET 读取会先跑一次有界同步（最多 2 页）；完整追平由面板「同步」按钮触发。

CSV：UTF-8 BOM、CRLF、最多 20,000 行；超出时带 `x-usage-lens-truncated: true`。
「导出 CSV」通过 `host.origin` 拼出当前插件的 API 地址，用宿主 `openUrl` 打开下载。

## 不可用例

旧 Host 不提供 `host.usage` 时：所有视图返回
`{ available: false, state: "unavailable", reason: "host-usage-unavailable" }`，
面板显示不可用提示；不退回扫描日志或伪造数字。
