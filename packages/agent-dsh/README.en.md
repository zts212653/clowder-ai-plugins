# DeepSeek Harness Desktop adapter

[Chinese](README.md)

The adapter supplies a native system identity patch and translates DSH ACP session updates and terminal responses to Agent Adapter v1. The Host authorizes the workspace and executable, writes the private patch and manages the ACP process. Resume requires a verified native session ID. The adapter reports quota as unsupported.

This alpha uses an isolated Desktop and a loopback model. The default launch grant, member login, tool approval and desktop onboarding still need product acceptance.

This version is a candidate for the paired Host. Once the official catalog lists it, install and enable it in Settings → Plugins, then select the client in member settings. To resume after disabling it, enable the same plugin entry.

Saved ACP routes display the model name and provider while retaining their full IDs. Removed models stay visible on existing members until a replacement is selected.

Saved standalone DSH CLI members use the paired Host to verify the installed `@deepseek-ai/dsh` 0.2.1-rc.2 launcher and ACP profile on Windows, macOS, or Linux. The Host retains invocation-scoped MCP and tool approval authority. Windows Desktop keeps its separate native identity patch and process authorization.
