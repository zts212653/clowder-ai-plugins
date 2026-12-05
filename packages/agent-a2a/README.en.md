# HTTP A2A adapter

[简体中文](README.md)

This bundled Clowder AI adapter calls remote members through JSON-RPC `tasks/send`. The Host binds the remote URL and credentials to each request. If local waiting is cancelled after dispatch, the remote service determines whether the task has stopped.
