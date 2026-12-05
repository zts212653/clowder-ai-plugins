# H9 Agent archives

Use the Host built from `next` with [Host PR #2267](https://github.com/zts212653/clowder-ai/pull/2267) and the plugin sources from [plugin PR #258](https://github.com/zts212653/clowder-ai-plugins/pull/258). The nine packages expose eleven first-party client and carrier combinations. Start the Host using its normal build and launch instructions. A working native client and an account with available quota are required for each provider you use.

## Build the nine archives

Use a clean Git checkout of the plugin PR, Node.js 24, npm 11, and tar. The command builds the Claude bundle from the pinned SDK and esbuild versions, packs all nine candidates, checks their SHA-512 content digests, and prints the archive and content digests for each package. An archive generated with different compression passes when its unpacked file bytes and paths match the content pin. Preserve the checkout’s Git attributes when copying the source.

```sh
git clone https://github.com/zts212653/clowder-ai-plugins.git
cd clowder-ai-plugins
git fetch origin refs/pull/258/head
git switch --detach FETCH_HEAD
npm --prefix packages/agent-claude-code/candidates/sdk-v2 install --include=dev --ignore-scripts --no-package-lock --no-audit --no-fund --workspaces=false
npm run pack:h9-agents -- ./agent-archives
```

## Install and verify

Open Plugin Manager in your local Host, choose the local archive upload action, and select each of the nine `.tgz` files from `agent-archives`. Enable each installation. For an existing installation, use the manager's in-place upgrade or replacement flow and verify the proposed ID and digest. Open member settings and select the Agent Client and carrier. Choose a plugin in advanced settings if more than one eligible implementation is installed. Preserve the role's account, workspace and native history. Send a short message in the original thread and verify a new response from that adapter. An enabled package alone only confirms its lifecycle state.

| Agent Client | Carrier | Plugin contribution | Version |
| --- | --- | --- | --- |
| Claude Code | CLI | `official.agent-claude-code/claude-code` | `0.1.0-alpha.3` |
| Claude Code | SDK | `local.agent-claude-code-sdk-candidate/claude-sdk` | `0.1.0-alpha.9` |
| Codex | CLI | `official.agent-codex/codex` | `0.1.0-alpha.4` |
| Codex | App Server | `local.agent-codex-app-server-candidate/codex-app-server` | `0.1.0-alpha.15` |
| Antigravity | CLI, ACP | `official.agent-agy/agy` | `0.1.0-alpha.6` |
| Kimi | CLI, ACP | `official.agent-kimi/kimi` | `0.1.0-alpha.5` |
| OpenCode | CLI | `local.agent-opencode-run-json-candidate/opencode-run-json` | `0.1.0-alpha.2` |
| OpenCode | ACP | `official.agent-opencode/opencode` | `0.1.0-alpha.3` |
| DeepSeek Harness | ACP | `official.agent-dsh/dsh` | `0.1.0-alpha.9` |

The three `local.*` identities belong to the V2 candidates in the Codex, Claude Code and OpenCode source trees. Native authorization uses the matching contribution and verified archive or package content digest. [Versioned SHA-512 pins](../scripts/pack-h9-agents.mjs)

## Host coverage and release status

For these Agent adapters, merge [#2267](https://github.com/zts212653/clowder-ai/pull/2267) into upstream `next`, build that checkout, then install the nine archives from plugin PR #258. From a clean Host checkout on a local branch based on `next`:

```sh
git fetch https://github.com/zts212653/clowder-ai.git refs/pull/2267/head
git merge --no-edit FETCH_HEAD
```

The Windows validation merged the H9 tree with upstream `next@e86a0c88c` cleanly and installed the original six archives in a fresh Host project. Individual accounts, native CLI versions and existing conversations still affect model invocation. On Windows, the OpenCode Run JSON adapter admits the verified 2.4.3 and 2.4.4 executable digests.

Two adjacent Host PRs extend this experience. [#2139](https://github.com/zts212653/clowder-ai/pull/2139) covers additional DSH member settings, including model, effort and Fast display. [#2207](https://github.com/zts212653/clowder-ai/pull/2207) covers additional Windows ACP stop and recovery behavior. Both are optional for the local archive installation. Developers who require the full behavior of those two PRs must reconcile the overlapping Host changes. At heads `5bdf821e3` and `e310b6a94`, each produced merge conflicts with H9. A clean three-PR merge has not been demonstrated.

These candidates ship as private packages for local archive installation. Public npm release and catalog activation require each package’s verified first publication and Trusted Publisher receipt. [Publication requirements](npm-publication.md)
