# HeiNote

[Chinese](README.md) · English

Open the HeiNote web app in the Clowder workbench and use `heinote_invoke` to search, read, and edit notes.

## Setup

1. Install this plugin on a Clowder Host that supports floating toolbars for full-page views. See [Host PR #2221](https://github.com/zts212653/clowder-ai/pull/2221) (`next` branch).
2. Create a HeiNote Agent token in account settings. Enable embedding to open HeiNote in the workbench and select read-write access to edit through MCP.
3. Save the token in plugin settings, enable the plugin, and open HeiNote from the workbench tools list.

`heinote_invoke` uses the configured token to send JSON requests to the content APIs under `/api/v1/{spaces,pages,search,databases,memos,todos}` (excluding webhook, events, admin, embed, and auth endpoints). Use the HeiNote CLI for binary attachments. [HeiNote Agent API](https://heinote.shrc.babelgo.cn/api/v1/agent-api.md)
