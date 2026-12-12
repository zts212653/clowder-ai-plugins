# CodeAgent dual-mode adapter

[中文](README.md)

This plugin provides `official.agent-codeagent` with two carriers: the primary `codeagent` carrier drives the native `serve` (app_server) API, and the fallback `codeagent-cli` carrier drives the Claude-compatible `--print --output-format stream-json` mode. Both share the local `.cac` configuration, model cache, and session history.

The Host authorizes the workspace, the executable, and a private run directory. The plugin only launches the native process, projects its events, and records the native binding and local history.

## Local installation

Install workspace dependencies and run the package tests from the repository root:

```bash
pnpm install
pnpm --filter @clowder-ai/agent-codeagent test
```

Then use Settings → Plugins in the Host to install from the local directory `packages/agent-codeagent`. After installation, choose the client and carrier in member settings. Use `codeagent` by default, and use `codeagent-cli` only when an intranet build predates `serve` or must match Claude Code flags exactly.

## The two modes

The `codeagent` mode (recommended) starts the local `codeagent serve` process and drives sessions over HTTP and SSE. MCP servers are written into a cloned `.cac.json` under an isolated Shadow HOME, so the real user profile is never modified. Read-only turns additionally stage a settings file with `permissions.deny`. The terminal outcome comes from SSE and falls back to the local JSONL transcript when the stream drops.

The `codeagent-cli` mode invokes `codeagent --print --output-format stream-json` with the same flags Claude Code uses: `--permission-mode`, `--model`, `--effort`, `--append-system-prompt-file`, `--mcp-config`, and `--add-dir`. Before each turn the plugin probes `--help` and drops flags the installed build does not understand, so 1.2605 keeps working. If an old build ignores `stream-json` and prints plain text, the plugin degrades to text events instead of failing the turn.

The `codeagent-cli` mode does not support native compaction. Use `codeagent` when history compaction is required.

## Windows notes

- Corporate installs often wrap the CLI in `codeagent.cmd` or `.bat`. The plugin launches those through `cmd.exe /d /s /c call` so arguments are quoted correctly.
- When the plugin calls `codeagentcli.exe` directly, it adds `custom/cert.pem` from the install root to `NODE_EXTRA_CA_CERTS` for intranet root certificates, and leaves any existing value untouched.
- Builds from 1.2616 onward install to `versions/<version>/bin`; both that layout and the flat `bin` layout are supported.
- Workspace paths containing 8.3 short names are resolved to their long form so `serve` can route SSE by directory.
- Electron wrapper shells shipped beside `resources/app.asar` are detected and skipped.

## Intranet acceptance checklist

1. Prove MCP injection in `codeagent` mode: run a turn with an approved server, confirm the isolated HOME `.cac.json` lists only approved servers, and confirm the real user profile is unchanged.
2. Prove version coverage: on 1.2605 check argument trimming and plain-text fallback for `codeagent-cli`; on 1.2615 and later check streamed text, thinking, tool calls, and usage in `codeagent` mode.
3. Prove read-only behavior: `permissions.deny` and `--permission-mode plan` reject file writes and execution tools.
4. Prove cancellation and compaction: `cancel` aborts the native process and stops SSE; compaction calls `/summarize` and publishes compaction evidence.
5. Prove history: local session lists and details read `.cac/history.jsonl` and fall back to scanning `projects/*/*.jsonl`.

## Security boundaries

The plugin never reads or rewrites MCP configuration in the real user profile. It reads `.cac` only for model cache and credential presence. Session identifiers must match the declared pattern, and local history paths are checked for symlinks and escapes.
