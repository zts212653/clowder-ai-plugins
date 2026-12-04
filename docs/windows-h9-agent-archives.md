# Windows H9 Agent archives

Use the Host built from `next` with [Host PR #2267](https://github.com/zts212653/clowder-ai/pull/2267) and the plugin sources from [plugin PR #258](https://github.com/zts212653/clowder-ai-plugins/pull/258). These instructions cover the six independent Agent adapters on Windows. Start the Host using its normal build and launch instructions. A working native client and an account with available quota are required for each provider you use.

## Build the six archives

Use a clean Git checkout of the plugin PR, Node.js 24 and npm 11. The CLI below builds the Claude bundle from the SDK and esbuild versions pinned in its package manifest, packages all six adapters, verifies SHA-512 against the Host pins, and prints the filename and SRI of each accepted archive. The other five packages contain their runtime sources. Keep the checkout's Git attributes when copying these files.

```sh
git clone https://github.com/zts212653/clowder-ai-plugins.git
cd clowder-ai-plugins
git fetch origin refs/pull/258/head
git switch --detach FETCH_HEAD
npm --prefix packages/agent-claude-code/candidates/sdk-v2 install --include=dev --ignore-scripts --no-package-lock --no-audit --no-fund --workspaces=false
npm run pack:h9-agents -- ./agent-archives
```

## Install and verify

Open Plugin Manager in your local Host, choose the local archive upload action, and select each of the six `.tgz` files from `agent-archives`. Enable each installation. For an existing installation, use the manager's in-place upgrade or replacement flow and verify the proposed ID and digest. Open member settings and select the corresponding adapter for each role. Preserve the role's account, workspace and native history. Send a short message in the original thread and verify a new response from that adapter. An enabled package alone only confirms its lifecycle state.

| Adapter | ID in Plugin Manager | Version |
| --- | --- | --- |
| DeepSeek Harness | `official.agent-dsh/dsh` | `0.1.0-alpha.7` |
| Codex App Server with watcher | `local.agent-codex-app-server-candidate/codex-app-server` | `0.1.0-alpha.15` |
| Claude Code SDK | `local.agent-claude-code-sdk-candidate/claude-sdk` | `0.1.0-alpha.9` |
| Antigravity | `official.agent-agy/agy` | `0.1.0-alpha.4` |
| Kimi | `official.agent-kimi/kimi` | `0.1.0-alpha.4` |
| OpenCode Run JSON | `local.agent-opencode-run-json-candidate/opencode-run-json` | `0.1.0-alpha.1` |

The three `local.*` identities belong to the tested V2 candidates in the Codex, Claude Code and OpenCode source trees. Native authorization uses the exact contribution and archive digest. [Versioned SHA-512 pins](../scripts/pack-h9-agents.mjs)

The official npm registry returned 404 for these six exact package/version pairs on 2026-12-04. The installation path for this pair is local archive upload. Public npm and live catalog activation have no announced release date. The DSH member settings UI and Windows recovery work have their own reviews in [Host #2139](https://github.com/zts212653/clowder-ai/pull/2139) and [Host #2207](https://github.com/zts212653/clowder-ai/pull/2207).
