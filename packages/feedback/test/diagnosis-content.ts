// A small valid report for delivery, recovery and history tests.
export const diagnosticBody = `## 根因假设清单
可能是目录索引更新超时。支持证据 E2 描述操作无结果。反证 E1 仅能确认环境，尚不能排除读取失败。置信度低。
## 定位线索
工作区索引。E2 仅描述现象，首次异常时间和 HTTP 状态缺失。
## 最小复现与验证方法
打开目录并刷新，核对索引响应能否在五秒内返回 200。
## 证据缺口与下一步取证
缺请求关联。复现时在网络面板按 /api/workspace 过滤，记录 statusCode 和 reqId。`;
