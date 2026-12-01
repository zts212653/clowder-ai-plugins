# 用量洞察（official.usage-lens）

只读汇总本机 Agent 调用的用量与成本。数据来自 Host 已批准的使用量读取接口
`host.usage.listInvocations`（Contract `0.4.0-candidate.0`；该端口由 Host PR #2199 /
SDK 提交 `bc2d700` 定义）。本包是零依赖的 builtin 模块，直接消费 Host 注入的
`host.usage`，不依赖 SDK 的发布节奏；插件不自行扫描日志、不估算 Host 未报告的成本。

[English guide](README.en.md)

## 三入口

| 入口 | 锚点 | 视图 |
| --- | --- | --- |
| 左侧导航 | `nav.cafe` | 对话维度（`usageLens.page`） |
| 面板工具 | `panel.tools` | 侧栏用量（`usageLens.beside`，并排打开） |
| 成员页操作 | `members.actions` | Agent 维度（`usageLens.agents`） |

## 数据与存储

- 物化索引：`context.dataPath/usage-index.sqlite`（WAL）。主键与幂等键为
  `(ownerId, invocationId, catId)`：同一台实例上不同 owner 的数据互不可见。
- 可见性：列表、聚合、CSV 每次读取前都用 Host 线程目录
  `threads.list({ threadIds })` 复核物化过的对话，并生成一个**请求私有**的
  scope（并发请求各用各的 scope id，互不覆盖），SQL 只在该 scope 内读取；
  复核失败时不返回任何行。
- 断点回填：游标与过滤条件按 owner 写入 `context.storage`（键
  `usage-lens:checkpoint:v2:<ownerHash>`），并与物化库 `indexId` 绑定。
  每一页先提交 SQLite，再写检查点；中断后最多重读一页，UPSERT 保证不重复。
  空页也可能带游标，必须继续跟随（Host 契约）。
- 重建：物化库被删除或替换（`indexId` 不匹配、或增量位点对应空库）时自动全量回填，
  不会沿用旧的增量起点漏掉历史。`status` 与列表共用同一完整性判定，
  空库不会被旧 checkpoint 认证为完整。
- 增量续跑：完成一次全量后从最近一条 `recordedAt` 前 1 小时重叠读取，接住迟到入账。
- 原始 checkpoint 与全库行数只留在内部，响应里只出现经同一可见范围约束的合计。
- `accountRef` 只保存 Host 生成的匿名引用，不保存任何账号、邮箱或登录身份。

## 成本口径

- **精确成本**：`costEstimated === false`。
- **估算成本**：`costEstimated === true`。
- **口径未知**：`costUsd` 存在但 `costEstimated` 缺省（历史 carrier 可能保存了实际
  成本却没打标记）。这类数字单独汇总、明细显示为 `$x?`，既不冒充精确也不并入估算。
- Token 汇总只用 Host 报告的值，缺省计为未知而不是 0。

## 发布状态

本包当前标记为 `private`：`main` 的 publication-readiness 门禁要求新增公开包在合并前
已有 registry 首次发布与 Trusted Publisher 记录，而本轮 Phase 2 不做 npm 发布。
包仍可作为 Host builtin 从仓库目录安装；首次发布（bootstrap + 信任记录）由后续
发布步骤单独完成，届时移除 `private` 并在 `catalog/publication-readiness.json` 登记。

## 接口

`GET api?view=status|rows|threads|agents|summary|beside|csv&range=all|7d|30d`
（另支持 `sinceMs` / `untilMs` / `threadId` / `catId` / `model` / `limit` / `offset`）。
所有视图共用同一套筛选与可见性范围，CSV 不会比列表多出对话。

`POST api` body `{ action: "sync", maxPages? }` 或 `{ action: "resync" }`。
GET 读取会先跑一次有界同步（最多 2 页）；完整追平由面板「同步」按钮触发。

`GET api/<file>?view=csv…` 是下载子路径（`<file>` 形如
`usage-lens-<时间戳>.csv`）；它与 `GET api?view=csv` 返回同一份 CSV。

回填未完成时视图返回 `state: "partial"` 与 `partial: true`。
「导出 CSV」通过 `host.origin` 拼出当前插件的下载地址（保留当前 threadId 等筛选），
用宿主 `openUrl` 打开；浏览器按 URL 的文件名保存。
CSV 使用 UTF-8 BOM 与 CRLF；单次导出受 Host 的 1 MiB 响应体上限约束（约 4,000 行），
超出上限或回填未完成时文件名带 `-partial`，表示文件只覆盖已同步/已导出的部分。
下载 handler 以**最终构建的字节**为准：若预检链接的名字已过期（例如点击前用量增长），
它会 302 到与最终内容一致的 `-partial`/普通文件名（同权限、同 handler），
浏览器按最终 URL 命名，因此文件名始终对应实际导出的内容。
升级（普通名 → `-partial`）在重定向之后仍会执行；降级（`-partial` → 普通名）只做一次，
最多 `partial → 普通 → partial`，既不会抖动，也不会出现「无标截断」。
Host 不允许插件设置 `content-disposition`，所以下载文件名由 URL 与响应
`content-type: application/octet-stream` 决定；插件不设置自定义响应头。

## 不可用例

旧 Host 不提供 `host.usage` 时：所有视图返回
`{ available: false, state: "unavailable", reason: "host-usage-unavailable" }`，
面板显示不可用提示；不退回扫描日志或伪造数字。

线程目录暂时不可用时：视图返回 `state: "visibility-unavailable"` 且不返回任何行，
CSV 返回 503；宁可空着也不展示可能已撤权的旧行。

侧栏（Beside）只在有当前对话时显示；没有 `threadId` 时返回空态
（`hasThread: false`、不带全局合计），不汇总全部对话。
