# 桌面部署

以当前实例实际日志位置为准。标准布局的 `data/logs` 下有 `main.log`、`desktop.log` 与 `api/`。迁盘、隔离部署或非标准布局时不要猜其他安装目录。启动失败界面若有「打开日志目录」，可请用户从那里核对同一时间段内的脱敏线索。

| 症状 | 子系统与日志信号 | 对应版本源码入口 |
| --- | --- | --- |
| 未开窗、卡在启动页、窗口消失 | 先查 `main.log` 的窗口、启动页与渲染失败顺序，再看服务是否已就绪 | `desktop/main.js`、`desktop/window-recovery.js` |
| 子服务无法启动、端口或连接失败 | 看 `desktop.log` 里具体服务与最早的启动失败、退出码、探活超时或端口占用信号。区分进程退出和进程仍在但探活不通 | `desktop/service-manager.js`、`desktop/startup-services.js`、`desktop/startup-error-diagnostics.js` |
| 窗口已开但页面或成员异常 | 把就绪时间与 `api/` 中随后请求的路径、状态、错误码及组件对齐。窗口就绪不能证明插件和成员可用 | `desktop/runtime-web-server.js`、`packages/api/src/index.ts` |
| 多个操作同时卡顿 | 比较 API 事件循环记录、服务探活与窗口事件。只看到渲染异常时，补窗口侧证据 | `desktop/startup-timing.js`、`packages/api/src/infrastructure/telemetry/cpu/event-loop-tripwire.ts` |

安装版无需有源码。建议仅抄录版本、发生时间、失败服务、阶段、退出码或状态码，区分实际观察与待核对项。当前桌面日志与经过标记核验的轮转段共享采样上限。未命中时说明覆盖缺口，不要求用户打包目录、上传环境变量、启动参数或完整日志。
