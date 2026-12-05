# HTTP A2A 接入插件

[English](README.en.md)

Clowder AI 的内置 HTTP A2A 插件使用 JSON-RPC `tasks/send` 调用远端成员。Host 为每次请求绑定远端地址和凭据。任务派发后，取消本地等待时，由远端确认任务是否终止。
