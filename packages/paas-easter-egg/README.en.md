# PaaS Easter Egg Vouchers and Exploration

[简体中文](README.md)

A campaign plugin from Clowder AI and the PaaS Technology Development Department. It requires a Host that supports Contract `0.4.0-candidate.0`, declared tools and webhooks, thread-member lookup, plugin storage, and sandboxed PDL workbenches. Install the current build from a local directory.

## Installation and participation

1. Build with Node 22.18 or later and pnpm. In the Host plugin manager, install from this package directory and enable the plugin. No configuration or additional account is required.
2. Send the exact passphrase `/PaaS-clowder-ai` in a chat. Available members sign in a relay. Three or more members fill three seats, two members issue on the second signature, and a sole member issues directly, including a CodeAgent-only setup. Reprocessing the same trigger message reuses the original voucher. The passphrase can accompany an @mention or a short note. The original conversation shows the voucher ID and actual number of signers.
3. Open **PaaS Easter Egg** in the workbench on the right. Pick the current voucher or browse older ones. If signing has not started or is still in progress, the workbench shows **Unsigned**, a trusted reason, and **Recheck** without creating a voucher or enabling downloads. Preview a new name, shared vision, or the Minimal White and Warm Apricot themes. Save your changes, then use Download HTML Voucher to save a single file, or copy the summary or full HTML. Older Hosts copy the full HTML automatically. Paste it into an .html file to open it offline.

## Campaign prizes

- Tier 1 asks for a voucher screenshot and one sentence about your actual experience. There are 15 insulated travel cups, 15 folding rain-or-shine umbrellas, 20 magnetic phone stands, and one lucky winner who receives all three.
- Tier 2 asks for evidence of the collaboration and outcome from a real task. There are three wireless ergonomic mice, three active noise-cancelling wireless headphones, and five 100W or 35W fast-charging power banks. Judging considers practical value, completeness of multi-model collaboration, and originality. The workbench cycles through five batches of four ideas. The ideas are optional, and any real development task is welcome.

## Data and access

Vouchers are scoped to the initiating user and thread. The Host authorizes webhook access for the local owner. Issuance uses the Host-authenticated human trigger and actual signers. The plugin filters recognizable sensitive formats and escapes text before export. Enter text suitable for public sharing and check screenshots before posting. The plugin does not upload vouchers or submit campaign entries. The Host withdraws entry points and operations when disabled. Vouchers stay in the Host plugin store and can be reopened in the original thread after re-enabling. The fingerprint identifies the content version for manual comparison.

## Development and verification

This package uses the Host builtin interface and has no production dependencies. The PaaS Technology Development Department maintains the campaign text and assets. Package maintenance takes place in the upstream plugin repository.

From the package directory, run `pnpm typecheck`, `pnpm build`, and `pnpm test`. From the plugin repository root, run `pnpm test:package-inventory`. Install from the freshly built directory, and reinstall the build after changing the plugin.
