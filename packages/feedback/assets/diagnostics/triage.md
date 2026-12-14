# 通用诊断顺序

先对齐 E1 的系统、部署、版本及源码标记，E2 的触发操作、时间、预期与实际结果，以及 E3 起每个来源的实际覆盖。用最早相关异常和前一步成功建立时间线。把用户描述、日志事实和推测分开，说明替代解释、置信度与可推翻假设的观察。指南里的信号只用于定位。

## 证据怎样读

- API 常将入口和结果分行写入。在同一实例、进程与短时间段内按 `reqId` 关联 `method`、去参数的 `path` 或 `url`、`statusCode` 与 `dur`。普通信息级也会记录 HTTP 失败。只有完成行时，保留状态并注明路由缺失，不能凭相邻行猜接口。
- 覆盖摘要给出 UTC 时间窗、读取量、样本级别和匹配、分组数。采样截断表示更早字节或其他文件没读到，摘要截断表示部分组未列出。组内 `count`、`last`、`maxDur` 是同类记录在短时间内的次数、最后时间和最大耗时。请求数、日志行数和用户故障数可能不同。无时间的文本只能作为线索。
- 区分未采集、目录不可读、来源不存在、坏行、时间窗外和窗内无匹配。缺证时明确指出哪类信号能区分假设，给出具体只读取证方法和应观察的差异。反馈分析只使用已提供的脱敏日志，不自行打开原始目录。

## 从症状选择入口

以下 API 相对路径以 `packages/api/src/` 为根，仅用于有对应版本源码的所选项目。

| 现象 | 子系统和可核对信号 | 源码入口 |
| --- | --- | --- |
| 未发现客户端或建成员失败 | 接入探测的候选、可用性、选择和创建响应。注册数不能代替本次真实调用 | `routes/agent-adapters/agent-access-routes.ts`、`routes/cats.ts` |
| 配置或模型行为不符合预期 | 对照产品默认值、界面保存值、本轮实际载体与调用参数。缺任一环便注明，含 Fast 等模式 | `domains/plugin/declared/member-agent-provider-choice.ts`、`domains/cats/services/agents/invocation/invoke-single-cat.ts` |
| 已发送却无结果、重复或部分失败 | 消息进入、队列等待、启动、退避与终态。比较失败成员和同期成功成员的错误码、`reason`、`err.message` 与顶部调用点 | `routes/messages.ts`、`routes/queue.ts`、`domains/cats/services/agents/invocation/QueueProcessor.ts` |
| 插件找不到、工具失效、页面加载失败 | 看 `pluginId` 对应的安装、启用、激活与资源挂载，再看请求方法和状态。503 需区分启动中、依赖缺失与运行失败 | `domains/plugin/manager/initial-plugin-installation.ts`、`domains/plugin/declared/declared-static-resources.ts`、`routes/plugin/plugin-webhook-forwarding-routes.ts` |
| 整体迟滞或超时 | 比较同窗其他请求与 `event-loop-tripwire.YYYY-MM-DD.ndjson` 的时间、阶段、时长、`attribution` 和 `topFrames` | `infrastructure/telemetry/cpu/event-loop-tripwire-report.ts` |
| 反馈处理中断或平台提交不明 | 区分本地草稿、调用终态、平台回执、附件评论。结果未知先核对已有回执，不重复提交 | 插件仓 `packages/feedback/src/analysis.ts`、`service.ts`、`providers.ts` |

`event_loop_stall` 通知与分段采样不能累加成总耗时。采样帧只表明当时在执行，`event_loop_observer_gap` 表示观察缺口，`event_loop_observer_suppressed` 表示记录被限量。单条慢请求或超时不足以断言主线程阻塞。

**有源码**时用只读的 `git rev-parse HEAD` 核对运行构建标识，仅在获准的所选项目内查相关入口和实际调用点。**无源码**时根据版本、状态与日志定位到可确认阶段，源码路径只作维护者查找方向，不要求用户安装或搜索仓库。不要披露完整地址、路径、身份、会话、认证、请求内容或原始环境。
