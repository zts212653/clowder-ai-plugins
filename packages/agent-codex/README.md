# Codex Agent 适配器

[English](README.en.md)

同一个内置插件提供 Codex CLI exec 与 App Server。CLI 通过受控 stdin 发送回合。App Server 使用 JSON-RPC 接续原生线程、过滤其他回合通知、处理追加和取消，并支持 Host 授权的交互请求与守望。

在配对 Host 的「设置 → 插件」管理此内置插件。在成员设置中选择对应客户端和载体。
