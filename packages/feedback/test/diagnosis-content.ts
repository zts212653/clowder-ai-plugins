// A small valid report for delivery, recovery and history tests.
export const diagnosticBody = `## 根因假设清单
可能是目录索引更新超时。支持证据 E3 有 index_timeout。反证 E2 没有反映读取失败。置信度中。
## 定位线索
工作区索引。首次异常 12:01:05，HTTP 504，来源 E3。
## 最小复现与验证方法
打开目录并刷新，核对索引响应能否在五秒内返回 200。
## 证据缺口与下一步取证
缺请求关联。复现时在网络面板按 /api/workspace 过滤，记录 statusCode 和 reqId。`;
