# Web / 源码部署

当前实例的 API 日志目录由 Host 提供。常见位置是 `data/logs/api`，通常有 `api.log` 或按日轮转的 `api.*.log`。所选项目的 `logs` 是独立的可选来源。浏览器控制台和网络面板没有自动采集。

| 症状 | 优先区分的信号 | 对应版本源码入口 |
| --- | --- | --- |
| 首屏空白、按钮不响应 | 浏览器资源是否加载、点击时是否产生请求、响应后有无渲染错误 | `packages/web/src/pdl/PdlAppHost.tsx`、`packages/web/public/pdl/engine/frame.js` |
| 连接失败或访问被拒 | 核对同一页面的接口、401/403 及返回的错误码。区分会话、访问范围与直连或代理入口差异 | `packages/web/src/utils/api-client.ts`、`packages/api/src/routes/local-owner-gate.ts` |
| 发送后没有新消息 | 区分发送请求失败、后端排队、执行已结束而页面未更新。对齐 `/api/messages` 与后续读取和队列状态 | `packages/web/public/pdl-app/chat.js`、`packages/api/src/routes/messages.ts` |
| 工作台预览打不开 | 区分解析文件、读取文件、预览文档及页面显示。核对 `/api/workspace/` 各步的状态和响应类型 | `packages/web/src/pdl/useWorkbenchBindings.ts`、`packages/api/src/routes/workspace-file-source-routes.ts` |

没有对应版本源码时，建议用户只观察一次已授权操作。在浏览器开发者工具“网络”面板按相关路径筛选 Fetch/XHR，记录触发时间、方法、去参数的路径、状态与耗时。页面显示问题再核对控制台首个相关错误和相对文件名。不要导出 HAR、请求头、请求体或会话链接。若服务端已正常响应而页面仍异常，优先补渲染端证据。
